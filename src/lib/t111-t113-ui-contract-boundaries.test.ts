// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/state/store";
import { formatReplyMarkdown, formatTranscriptJson, formatTranscriptMarkdown, slugifyTranscriptFilename } from "@/lib/export-transcript";
import { FIRST_FRAME_ROWS, TRANSCRIPT_RAW_WINDOW_MAX, TRANSCRIPT_WINDOW_MAX, TRANSCRIPT_WINDOW_SIZE, capWindowEnd, firstFrameRow, focusWindowRange, resolveTranscriptWindow, restoreWindow, tailWindowStart } from "@/lib/transcript-window";
import { createMiniAppSitePresentation, managedMiniAppSites, normalizeManagedMiniAppSites, resolveAllowedMiniAppSites, type MiniAppSiteView } from "@/components/mini-apps/mini-app-site";
import type { MiniAppDocument, MiniAppSummary } from "../../shared/mini-apps";

describe("#3038 frontend transcript export contract boundaries", () => {
  const fixedDate = new Date("2026-09-08T12:00:00Z");

  it("redacts secrets across all surfaces, omits secret cards, strips Windows/POSIX paths, closes fences, and respects includeTools", () => {
    const token = "sk-proj-UiExportSecret1234567890abcd";
    const messages: Message[] = [
      {
        id: "m1",
        role: "user",
        kind: "text",
        sender: { name: `Alice ${token}` },
        text: [`Key ${token}`, '<attached-file path="C:\\Users\\ada\\Secret\\win-report.pdf" />', "```ts", "const k = 1;"].join("\n"),
        attachments: [
          { kind: "file", path: "/private/posix/spec.md", name: "/private/posix/spec.md", mime: "text/markdown" },
          { kind: "audio", path: "/private/audio/v.m4a", mime: "audio/mp4", text: `Voice ${token}` },
        ],
        at: 1_000,
      },
      { id: "m2", role: "bot", kind: "options", from: { botId: "b1", name: `Bot ${token}`, color: "blue" }, card: { title: `Approve ${token}`, subtitle: `Sub ${token}`, options: [`Opt ${token}`], answered: `Opt ${token}` }, at: 2_000 },
      { id: "m3", role: "bot", kind: "activity", from: { botId: "b1", name: `Bot ${token}`, color: "blue" }, tool: { name: `tool-${token}`, spoken: `ran ${token}`, ok: true }, at: 3_000 },
      { id: "m4", role: "bot", kind: "secret", secret: { requestKey: "rk-secret", target: "customSecret", label: `Secret ${token}`, description: "", placeholder: "", helpUrl: "" }, at: 4_000 },
    ];

    const md = formatTranscriptMarkdown({ title: `Chat ${token}`, messages, exportedAt: fixedDate, includeTools: false });
    expect(md).not.toContain(token);
    expect(md).not.toContain("rk-secret");
    expect(md).not.toContain("C:\\Users\\ada");
    expect(md).not.toContain("/private/posix");
    expect(md).not.toContain("Used tool");
    expect(md).toContain("win-report.pdf");
    expect(md).toContain("spec.md");
    expect(md).toContain("```ts\nconst k = 1;\n```");

    const rawJson = formatTranscriptJson({ title: `Chat ${token}`, messages, exportedAt: fixedDate, includeTools: false });
    expect(rawJson).not.toContain(token);
    expect(rawJson).not.toContain("rk-secret");
    expect(rawJson).not.toContain("C:\\Users\\ada");
    expect(rawJson).not.toContain("/private/posix");
    const parsed = JSON.parse(rawJson) as { title: string; messages: Array<{ id: string }> };
    expect(parsed.title).not.toContain(token);
    expect(parsed.messages.map((m) => m.id)).toEqual(["m1", "m2"]);

    const withToolsJson = JSON.parse(formatTranscriptJson({ title: "T", messages, exportedAt: fixedDate, includeTools: true })) as { messages: Array<{ id: string; tool?: { name: string; label: string } }> };
    expect(withToolsJson.messages.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
    expect(withToolsJson.messages[2]?.tool?.name).not.toContain(token);
    expect(withToolsJson.messages[2]?.tool?.label).not.toContain(token);

    const replyMd = formatReplyMarkdown({ text: `Reply ${token}\n\`\`\`js\nlet x = 1;`, author: `Bot ${token}`, at: 5_000 });
    expect(replyMd).not.toContain(token);
    expect(replyMd).toContain("```js\nlet x = 1;\n```");
    expect(slugifyTranscriptFilename("Ops Chat", new Date(2026, 8, 8), "json")).toBe("ops-chat-transcript-2026-09-08.json");
  });
});

describe("#3050 ai-daily overlay & trust boundaries", () => {
  const aiDailyDoc = (overrides: Partial<MiniAppSummary> = {}): MiniAppDocument => ({
    app: { id: "app-ai-daily", slug: "ai-daily", title: "AI Daily", description: "Digest", status: "active", revision: 1, templateVersion: 1, publisherBotIds: [], createdAt: 1, updatedAt: 1, ...overrides },
    html: "<p>AI Daily</p>",
    bindings: [],
    versions: [],
  });
  let iframe: HTMLIFrameElement;

  beforeEach(() => {
    iframe = document.createElement("iframe");
    iframe.srcdoc = "<!doctype html><p>AI Daily</p>";
    document.body.append(iframe);
    Object.defineProperties(iframe, { clientWidth: { configurable: true, value: 400 }, clientHeight: { configurable: true, value: 300 } });
  });

  afterEach(() => {
    iframe.remove();
    vi.restoreAllMocks();
  });

  it("enforces exact site allowlist and per-site history, selection, and retire() boundaries", () => {
    const doc = aiDailyDoc();
    expect(managedMiniAppSites(doc)).toEqual(["daily-x", "github-activity"]);
    expect(normalizeManagedMiniAppSites({ sites: ["daily-x", "daily-x", "github-activity"] })).toEqual(["daily-x", "github-activity"]);
    expect(resolveAllowedMiniAppSites(false, doc, { sites: ["daily-x", "github-activity"] })).toEqual([]);
    expect(resolveAllowedMiniAppSites(true, doc, { sites: ["daily-x", "github-activity"] })).toEqual(["daily-x", "github-activity"]);
    expect(resolveAllowedMiniAppSites(true, doc, { sites: ["daily-x"] })).toEqual([]);
    expect(resolveAllowedMiniAppSites(true, doc, { sites: ["github-activity", "daily-x"] })).toEqual([]);
    expect(resolveAllowedMiniAppSites(true, doc, { sites: ["daily-x", "github-activity", "mojo-poetry"] })).toEqual([]);

    const views: MiniAppSiteView[] = [];
    const presentation = createMiniAppSitePresentation({ sites: ["daily-x", "github-activity"], isCurrent: () => true, onView: (view) => views.push(view) });
    const postSpy = vi.spyOn(iframe.contentWindow!, "postMessage").mockImplementation(() => {});
    const viewport = { x: 0, y: 0, width: 320, height: 240 };
    const show = (site: string, opening: number, extra: Record<string, unknown> = {}) =>
      presentation.receive(
        new MessageEvent("message", { data: { mausMiniApp: 1, type: "site-show", id: `${site}-${opening}`, site, viewport, opening, ...extra }, source: iframe.contentWindow! as unknown as MessageEventSource, origin: "null" }),
        iframe,
        true,
      );

    show("daily-x", 1);
    expect(views.at(-1)).toMatchObject({ site: "daily-x", opening: 1, attempt: 1 });
    expect(presentation.setGithubSelection({ editionKey: "2026-12-23", repo: "org/repo" })).toBe(true);
    show("github-activity", 1);
    expect(views.at(-1)).toMatchObject({ site: "github-activity", opening: 1, attempt: 1 });
    expect(presentation.setGithubSelection({ editionKey: "2026-12-22", repo: "org/other" })).toBe(false);
    show("daily-x", 2, { retry: true });
    expect(views.at(-1)).toMatchObject({ site: "daily-x", opening: 2, attempt: 2 });

    presentation.retire();
    expect(views.at(-1)).toBeUndefined();
    expect(presentation.setGithubSelection({ editionKey: "2026-12-21", repo: "org/third" })).toBe(false);
    show("github-activity", 2);
    expect(postSpy).toHaveBeenLastCalledWith(expect.objectContaining({ error: "This site is unavailable." }), "*");
  });
});

describe("#3055 simple-mode visible-row-aware transcript windowing", () => {
  type Row = { id: string; visible: boolean };
  const isVisible = (row: Row) => row.visible;

  it("counts only visible rows across dense hidden tool runs, enforces raw cap, and preserves legacy behavior", () => {
    const dense: Row[] = [];
    for (let i = 0; i < 30; i++) {
      dense.push({ id: `v${i}`, visible: true });
      for (let j = 0; j < 5; j++) dense.push({ id: `h${i}-${j}`, visible: false });
    }
    const tailWin = resolveTranscriptWindow(dense, tailWindowStart(dense, 10, isVisible), 10, null, isVisible);
    expect(tailWin.hiddenCount).toBe(20);
    expect(tailWin.laterCount).toBe(0);

    const hiddenTail = [...dense, ...Array.from({ length: 40 }, (_, i) => ({ id: `tail-h${i}`, visible: false }))];
    expect(resolveTranscriptWindow(hiddenTail, 0, 10, dense.length, isVisible).laterCount).toBe(0);
    expect(capWindowEnd({ start: 0, end: dense.length }, hiddenTail, isVisible)).toEqual({ start: 0, end: null });

    const frameRows = [
      ...Array.from({ length: FIRST_FRAME_ROWS + 2 }, (_, i) => ({ id: `fv${i}`, visible: true })),
      ...Array.from({ length: 50 }, (_, i) => ({ id: `fh${i}`, visible: false })),
    ];
    expect(firstFrameRow(frameRows, isVisible)).toBe("fv2");
    expect(firstFrameRow(frameRows)).toBe(`fh${50 - FIRST_FRAME_ROWS}`);

    const focus = focusWindowRange(dense, 60, 10, isVisible);
    expect(focus.start).toBeLessThanOrEqual(60);
    expect(focus.end).toBeGreaterThan(60);
    expect(restoreWindow(dense, 0, 0, isVisible).start).toBe(0);

    const hugeHidden: Row[] = [
      { id: "old", visible: true },
      ...Array.from({ length: TRANSCRIPT_RAW_WINDOW_MAX + 50 }, (_, i) => ({ id: `big-h${i}`, visible: false })),
      { id: "new", visible: true },
    ];
    expect(hugeHidden.length - tailWindowStart(hugeHidden, TRANSCRIPT_WINDOW_SIZE, isVisible)).toBe(TRANSCRIPT_RAW_WINDOW_MAX);
    expect(capWindowEnd({ start: 0, end: null }, hugeHidden, isVisible).end).toBe(TRANSCRIPT_RAW_WINDOW_MAX);
    expect(capWindowEnd({ start: 0, end: null }, Array.from({ length: TRANSCRIPT_WINDOW_MAX + 5 }, (_, i) => ({ id: `m${i}`, visible: true })), isVisible).end).toBe(TRANSCRIPT_WINDOW_MAX);
    expect(tailWindowStart(300)).toBe(300 - TRANSCRIPT_WINDOW_SIZE);
  });
});
