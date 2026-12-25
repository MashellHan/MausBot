import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Message } from "@/state/store";
import { HandoffChip } from "./HandoffReply";

const row = (phase: "request" | "result", output?: string): Message => ({
  id: `h1-${phase}`, role: "bot", kind: "activity", at: 1,
  roomRequest: { id: "h1", phase },
  comm: { groupId: "room-1", threadId: "room-1-main", withBotId: "mira", withName: "Mira", withColor: "teal" },
  tool: { name: phase === "result" ? "Mira replied" : "Sent to Mira", ok: true, ...(output === undefined ? {} : { output }) },
});

const render = (message: Message) =>
  renderToStaticMarkup(createElement(HandoffChip, { message, bots: [], title: "Open Mira", onClick: () => {} }));

describe("HandoffChip", () => {
  it("shows the teammate's reply under the chip, with the rest behind a disclosure", () => {
    const markup = render(row("result", "Tests pass on main.\n\nDetails: 412 passed."));
    expect(markup).toContain("Mira replied");
    expect(markup).toContain('data-handoff-reply="h1"');
    expect(markup).toContain("Tests pass on main.");
    expect(markup).toContain("<details");
    expect(markup).toContain("Details: 412 passed.");
  });

  it("shows a one-line reply without a disclosure", () => {
    const markup = render(row("result", "Done."));
    expect(markup).toContain("Done.");
    expect(markup).not.toContain("<details");
  });

  it("keeps the plain chip for the request row and for a reply with no text", () => {
    for (const message of [row("request", "why"), row("result")]) {
      const markup = render(message);
      expect(markup).toContain('title="Open Mira"');
      expect(markup).not.toContain("data-handoff-reply");
    }
  });

  it("puts the hand-off's done-when on one muted line under the sent chip", () => {
    const sent: Message = { ...row("request"), roomRequest: undefined, tool: { name: "Sent to Mira", ok: true }, doneWhen: "the export opens in Numbers" };
    const markup = render(sent);
    expect(markup).toContain("Sent to Mira");
    expect(markup).toContain("data-handoff-done-when");
    expect(markup).toContain("Done when: the export opens in Numbers");
  });

  it("adds no done-when line when the hand-off set none", () => {
    const sent: Message = { ...row("request"), roomRequest: undefined, tool: { name: "Sent to Mira", ok: true } };
    expect(render(sent)).not.toContain("data-handoff-done-when");
  });

  it("marks the chip when the teammate's hand-off failed", () => {
    const failed: Message = { ...row("result"), tool: { name: "Mira — failed: the build broke", ok: false } };
    const markup = render(failed);
    expect(markup).toContain("Mira — failed: the build broke");
    expect(markup).toMatch(/<button[^>]*class="[^"]*text-danger/);
    expect(render(row("result", "Done."))).not.toContain("text-danger");
  });

  it("shows the files a hand-off passed as a compact single-line badge with expandable chips, and result files inline under the reply", () => {
    const report = { kind: "file" as const, path: "/data/attachments/1f0c.pdf", mime: "application/pdf", name: "report.pdf" };
    const spec = { kind: "file" as const, path: "/data/attachments/2a1b.md", mime: "text/markdown", name: "spec.md" };
    const sent: Message = { ...row("request"), roomRequest: undefined, tool: { name: "Sent to Mira", ok: true }, attachments: [report] };
    const withFiles = (message: Message, threadId?: string) =>
      renderToStaticMarkup(createElement(HandoffChip, { message, bots: [], title: "Open Mira", onClick: () => {}, threadId }));
    for (const message of [sent, { ...sent, doneWhen: "it opens" }, { ...row("result", "Done."), attachments: [report] }]) {
      const markup = withFiles(message, "chief-main");
      expect(markup).toContain("data-handoff-files");
      expect(markup).toContain("report.pdf");
      expect(markup).not.toContain("/data/attachments");
    }
    const multi = withFiles({ ...sent, attachments: [report, spec], doneWhen: "all checks pass" }, "chief-main");
    expect(multi).toContain("data-handoff-compact");
    expect(multi).toContain("data-handoff-files-badge");
    expect(multi).toContain("2 attachments");
    expect(multi).toContain('aria-expanded="false"');
    expect(multi).toContain("hidden");
    expect(withFiles(sent)).not.toContain("data-handoff-files");
    expect(render({ ...sent, attachments: undefined })).not.toContain("data-handoff-files");
  });

  it("places handoff result files inside the same reply card container for both single-line and multi-line replies", () => {
    const report = { kind: "file" as const, path: "/data/attachments/1f0c.md", mime: "text/markdown", name: "report.md" };
    const single = renderToStaticMarkup(createElement(HandoffChip, {
      message: { ...row("result", "Summary ready."), attachments: [report] },
      bots: [], title: "Open Mira", onClick: () => {}, threadId: "chief-main",
    }));
    expect(single).toMatch(/data-handoff-reply-card[^>]*>[\s\S]*Summary ready\.[\s\S]*data-handoff-files[\s\S]*report\.md/);

    const multiLine = renderToStaticMarkup(createElement(HandoffChip, {
      message: { ...row("result", "Summary ready.\n\nDetailed breakdown."), attachments: [report] },
      bots: [], title: "Open Mira", onClick: () => {}, threadId: "chief-main",
    }));
    expect(multiLine).toMatch(/data-handoff-reply-card[^>]*>[\s\S]*<details[\s\S]*<\/details>[\s\S]*data-handoff-files[\s\S]*report\.md/);
  });
});
