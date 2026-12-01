import { describe, expect, it } from "vitest";
import { isPureThoughtMessage, stripThoughtTags, ThoughtTagStreamParser } from "./thought-tags.ts";

describe("stripThoughtTags", () => {
  it("leaves ordinary conversational text untouched", () => {
    const text = "Here is the summary of your task.\nAll checks passed.";
    expect(stripThoughtTags(text)).toBe(text);
    expect(isPureThoughtMessage(text)).toBe(false);
    expect(stripThoughtTags(null)).toBe("");
    expect(stripThoughtTags(undefined)).toBe("");
  });

  it("strips leading, inline, multiple, case-insensitive, and empty thought/thinking blocks", () => {
    expect(stripThoughtTags("<thought> </thought> Let's wait for the background task notification.")).toBe(
      "Let's wait for the background task notification.",
    );
    expect(stripThoughtTags("<THOUGHT>\nstep 1\n</THOUGHT>\n\nFinal answer.")).toBe("Final answer.");
    expect(stripThoughtTags("<thinking>internal</thinking>Hello <thought>aside</thought> world!")).toBe(
      "Hello world!",
    );
    expect(stripThoughtTags("First line\n\n<thinking>hmm</thinking>\n\nSecond line")).toBe(
      "First line\n\nSecond line",
    );
  });

  it("strips unclosed trailing thought blocks and classifies pure-thought messages", () => {
    expect(stripThoughtTags("<thought>planning silently")).toBe("");
    expect(isPureThoughtMessage("<thought>planning silently</thought>")).toBe(true);
    expect(isPureThoughtMessage("<thought> </thought>")).toBe(true);
    expect(stripThoughtTags("Visible answer.\n\n<thinking>trailing leak")).toBe("Visible answer.");
    expect(isPureThoughtMessage("Visible answer.\n\n<thinking>trailing leak")).toBe(false);
  });

  it("preserves thought/thinking tags inside inline code spans and fenced code blocks", () => {
    const inline = "Use `<thought>example</thought>` in XML docs.";
    expect(stripThoughtTags(inline)).toBe(inline);

    const fenced = "Example:\n```xml\n<thought>keep me</thought>\n```\nDone.";
    expect(stripThoughtTags(fenced)).toBe(fenced);

    const tildeFence = "Example:\n~~~\n<thinking>also kept</thinking>\n~~~";
    expect(stripThoughtTags(tildeFence)).toBe(tildeFence);
  });

  it("resets unclosed inline backticks across paragraphs and does not treat 4-space indented backticks as a fence", () => {
    expect(stripThoughtTags("It`s fine.\n\n<thought>secret</thought>After.")).toBe("It`s fine.\n\nAfter.");
    expect(stripThoughtTags("It`s fine.\n<thought>secret</thought> After.")).toBe("It`s fine.\nAfter.");
    expect(stripThoughtTags("    ```\n<thought>secret</thought>Hi")).toBe("    ```\nHi");
    expect(stripThoughtTags("```\n<thought>fenced</thought>\n```\n<thinking>step 3</thinking> Done.")).toBe(
      "```\n<thought>fenced</thought>\n```\nDone.",
    );
  });

  it("hides partial trailing open/close tags when streaming is true", () => {
    expect(stripThoughtTags("Hello <tho", { streaming: true })).toBe("Hello ");
    expect(stripThoughtTags("<tho", { streaming: true })).toBe("");
    expect(stripThoughtTags("`<tho", { streaming: true })).toBe("`<tho");
  });
});

describe("ThoughtTagStreamParser", () => {
  const runChunks = (chunks: readonly string[]) => {
    const parser = new ThoughtTagStreamParser();
    const assistant: string[] = [];
    const reasoning: string[] = [];
    for (const chunk of chunks) {
      const out = parser.push(chunk);
      if (out.assistant) assistant.push(out.assistant);
      if (out.reasoning) reasoning.push(out.reasoning);
    }
    const tail = parser.flush();
    if (tail.assistant) assistant.push(tail.assistant);
    if (tail.reasoning) reasoning.push(tail.reasoning);
    return {
      assistantDeltas: assistant,
      assistantText: assistant.join(""),
      reasoningText: reasoning.join(""),
    };
  };

  it("splits cross-chunk <thought> and <thinking> tags into reasoning and visible reply", () => {
    const res = runChunks([
      "<tho",
      "ught> Let's think ",
      "carefully </thou",
      "ght>  Hello ",
      "world!<THIN",
      "KING>double check</thin",
      "king> Done.",
    ]);
    expect(res.reasoningText).toBe(" Let's think carefully double check");
    expect(res.assistantText).toBe("Hello world! Done.");
    expect(res.assistantDeltas.join("")).not.toContain("carefully");
    expect(res.assistantDeltas.join("")).not.toContain("<thought>");
  });

  it("strips empty <thought> </thought> + leading space before visible reply", () => {
    const res = runChunks(["<thought> ", "</thought>", " The answer is 42."]);
    expect(res.reasoningText).toBe(" ");
    expect(res.assistantText).toBe("The answer is 42.");
  });

  it("flushes an unclosed <thought> block only to reasoning, never assistant text", () => {
    const res = runChunks(["<thought>", "still deliberating", " at end of turn"]);
    expect(res.assistantText).toBe("");
    expect(res.reasoningText).toBe("still deliberating at end of turn");
  });

  it("flushes non-tag angle brackets like math comparisons as assistant text", () => {
    const res = runChunks(["Is a <", " b?", " Yes."]);
    expect(res.reasoningText).toBe("");
    expect(res.assistantText).toBe("Is a < b? Yes.");
  });

  it("preserves <thought> inside markdown fenced code blocks and inline backticks across chunks", () => {
    const res = runChunks([
      "Use `<thought>literal</thought>` or:\n\n```",
      "xml\n<thought>",
      "sample</thought>\n",
      "```\nAfter code. <thinking>secret</thinking> Next sentence.",
    ]);
    expect(res.reasoningText).toBe("secret");
    expect(res.assistantText).toBe(
      "Use `<thought>literal</thought>` or:\n\n```xml\n<thought>sample</thought>\n```\nAfter code. Next sentence.",
    );
  });

  it("resets stray inline backticks across blank lines and avoids false fences on 4-space indentation", () => {
    const stray = runChunks(["It`s fine.\n", "\n<thought>", "secret</thought>After."]);
    expect(stray.reasoningText).toBe("secret");
    expect(stray.assistantText).toBe("It`s fine.\n\nAfter.");

    const indented = runChunks(["    ", "```", "\n<thought>secret</thought>Hi"]);
    expect(indented.reasoningText).toBe("secret");
    expect(indented.assistantText).toBe("    ```\nHi");
  });
});
