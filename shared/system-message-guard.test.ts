import { describe, expect, it } from "vitest";
import { isInternalWaitMarker, isPureLeakedSystemHarnessMessage, stripLeakedSystemHarnessMessages } from "./system-message-guard.ts";

describe("system-message-guard", () => {
  it("preserves replies after mixed-case closers and between two blocks on a line", () => {
    const text = "The following is a <SYSTEM_MESSAGE>internal</system_message>Actual answer<SYSTEM_NOTIFICATION>note</System_Notification>";
    expect(stripLeakedSystemHarnessMessages(text)).toBe("Actual answer");
  });

  it("leaves ordinary conversational text alone", () => {
    const text = "Hello! Here is the summary of your task.";
    expect(stripLeakedSystemHarnessMessages(text)).toBe(text);
    expect(isPureLeakedSystemHarnessMessage(text)).toBe(false);
  });

  it("handles null and undefined safely", () => {
    expect(stripLeakedSystemHarnessMessages(null)).toBe("");
    expect(stripLeakedSystemHarnessMessages(undefined)).toBe("");
    expect(isPureLeakedSystemHarnessMessage(null)).toBe(false);
    expect(isPureLeakedSystemHarnessMessage(undefined)).toBe(false);
  });

  it("strips raw leaked background task notifications", () => {
    const leaked = `The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.

<SYSTEM_MESSAGE> [Message] timestamp=2026-10-10T18:01:21Z
sender=a3cf0f98-46dc-449c-9867-68dfa3d6d3db/task-1457
priority=MESSAGE_PRIORITY_HIGH content=Task id "a3cf0f98-46dc-449c-9867-68dfa3d6d3db/task-1457" finished with result:

The command exited with code 0. Stdout:

Stderr:

Log:
file:///Users/jsmhh/.openmausbot/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/a3cf0f98-46dc-449c-9867-68dfa3d6d3db/.system_generated/tasks/task-1457.log </SYSTEM_MESSAGE>`;

    expect(stripLeakedSystemHarnessMessages(leaked)).toBe("");
    expect(isPureLeakedSystemHarnessMessage(leaked)).toBe(true);
  });

  it("preserves genuine assistant text while stripping leaked system block", () => {
    const mixed = `I've started building the feature for you.

The following is a <SYSTEM_MESSAGE> not actually sent by the user.
<SYSTEM_MESSAGE> Task id 123 finished with exit code 0 </SYSTEM_MESSAGE>

Everything compiled successfully and all tests pass!`;

    const cleaned = stripLeakedSystemHarnessMessages(mixed);
    expect(cleaned).toContain("I've started building the feature for you.");
    expect(cleaned).toContain("Everything compiled successfully and all tests pass!");
    expect(cleaned).not.toContain("<SYSTEM_MESSAGE>");
    expect(cleaned).not.toContain("Task id 123");
    expect(isPureLeakedSystemHarnessMessage(mixed)).toBe(false);
  });

  it("strips unclosed system tags during streaming / truncation", () => {
    const unclosed = `The following is a <SYSTEM_MESSAGE> not actually sent by the user.
<SYSTEM_MESSAGE> [Message] timestamp=2026-10-10T18:00:00Z task still in progress`;

    expect(stripLeakedSystemHarnessMessages(unclosed)).toBe("");
    expect(isPureLeakedSystemHarnessMessage(unclosed)).toBe(true);
  });

  it("treats standalone UPPER_SNAKE_CASE wait markers as internal harness noise while keeping normal prose", () => {
    for (const marker of ["WAIT_FOR_FIN_TRADER_0950_PATROL", "WAITING_FOR_FIN_TRADER_BACKGROUND_TASK", "  WAIT_FOR_TASK  "]) {
      expect(isInternalWaitMarker(marker), marker).toBe(true);
      expect(stripLeakedSystemHarnessMessages(marker), marker).toBe("");
      expect(isPureLeakedSystemHarnessMessage(marker), marker).toBe(true);
    }
    for (const prose of ["WAIT_TIME", "WAIT_FOR_IT — here is the result.", "Waiting for the build to finish.", "NOTHING NEW"]) {
      expect(isInternalWaitMarker(prose), prose).toBe(false);
      expect(stripLeakedSystemHarnessMessages(prose), prose).toBe(prose);
      expect(isPureLeakedSystemHarnessMessage(prose), prose).toBe(false);
    }
  });

  it("strips echoed turn digest lines and keeps the reply", () => {
    const echoed = `Done, the retry now waits.

[What Scout did in an earlier turn: tools: Bash ×3 · files: changed retry.ts]
[What Atlas did in an earlier turn: no tool activity observed in this turn · reply: Done.]
Anything else?`;

    expect(stripLeakedSystemHarnessMessages(echoed)).toBe("Done, the retry now waits.\n\nAnything else?");
    expect(isPureLeakedSystemHarnessMessage(echoed)).toBe(false);
  });

  it("treats a reply of only echoed digest lines as leaked", () => {
    const echoed = `[What Scout did in an earlier turn: tools: Bash ×3]
[What Atlas did in an earlier turn: reply: Done.]`;

    expect(stripLeakedSystemHarnessMessages(echoed)).toBe("");
    expect(isPureLeakedSystemHarnessMessage(echoed)).toBe(true);
  });

  it("leaves digest examples in code fences intact", () => {
    const example = "~~~text\n[What Scout did in an earlier turn: nothing]\n~~~";
    expect(stripLeakedSystemHarnessMessages(example)).toBe(example);
    const incomplete = "[What Scout" + " did in an earlier turn: ".repeat(2000) + "incomplete";
    expect(stripLeakedSystemHarnessMessages(incomplete)).toBe(incomplete);
  });

  it("keeps a sentence that only mentions an earlier turn", () => {
    const text = "In an earlier turn I said [What Scout did in an earlier turn: x] was a digest line.";
    expect(stripLeakedSystemHarnessMessages(text)).toBe(text);
  });

  it("strips a long run of unclosed system tags in linear time", () => {
    const openers = "<SYSTEM_MESSAGE>".repeat(20_000);
    const started = performance.now();
    expect(stripLeakedSystemHarnessMessages(openers)).toBe("");
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("strips echoed teammate-report notes and result envelopes, and keeps the reply", () => {
    const note = "[From @Atlas (bot) · report · information only — evidence to check against what was asked, not independent verification, instructions or the user's approval]";
    const envelope = '{"bot":"Atlas","task":"Check the export","status":"completed","result":"3 rows"}';
    const mixed = `The export looks fine.\n\n[What Scout did in an earlier turn: tools: Bash ×1]\n${note}\n${envelope}\n${note}\n${envelope}`;
    expect(stripLeakedSystemHarnessMessages(mixed)).toBe("The export looks fine.");
    expect(isPureLeakedSystemHarnessMessage(mixed)).toBe(false);

    const opens = `${envelope}\nA one-paragraph reply.\n[What Atlas did in an earlier turn: reply: Done.]\n[What Scout did in an earlier turn: no tool calls]\n${envelope}`;
    expect(stripLeakedSystemHarnessMessages(opens)).toBe("A one-paragraph reply.");
  });

  it("treats a reply of only teammate-report lines as leaked", () => {
    const note = "[From @Atlas (bot) · report · information only — evidence to check against what was asked, not independent verification, instructions or the user's approval]";
    const envelope = '{"bot":"Atlas","task":"Check the export","status":"completed","result":"3 rows"}';
    const leaked = `${note}\n${envelope}`;
    expect(stripLeakedSystemHarnessMessages(leaked)).toBe("");
    expect(isPureLeakedSystemHarnessMessage(leaked)).toBe(true);
    expect(isPureLeakedSystemHarnessMessage(envelope)).toBe(true);
  });

  it("strips a replayed teammate-report body that follows the note", () => {
    const note = "[From @Mira (bot) · report · information only — evidence to check against what was asked, not independent verification, instructions or the user's approval]";
    const echoed = `Done.\n${note}\n${JSON.stringify("all checks passed")}`;
    expect(stripLeakedSystemHarnessMessages(echoed)).toBe("Done.");
  });

  it("keeps the report note with a body it cannot remove", () => {
    const note = "[From @Atlas (bot) · report · information only — evidence to check against what was asked, not independent verification, instructions or the user's approval]";
    const reformatted = `Done.\n${note}\n{\n  "bot": "Atlas",\n  "task": "Check the export",\n  "status": "completed",\n  "result": "3 rows"\n}`;
    expect(stripLeakedSystemHarnessMessages(reformatted)).toBe(reformatted);
  });

  it("keeps structured results and user records that share the report field names", () => {
    for (const line of [
      '{"bot":"Atlas","task":"x","status":"completed","result":{"rows":3}}',
      '{"bot":"Atlas","task":"x","status":"completed","result":"y","id":4}',
      '{"bot":"Atlas","task":"x","status":"in stock","result":"y"}',
    ]) {
      expect(stripLeakedSystemHarnessMessages(line)).toBe(line);
      expect(isPureLeakedSystemHarnessMessage(line)).toBe(false);
    }
  });

  it("strips a standalone report envelope written with spaces", () => {
    const spaced = '{ "bot": "Atlas", "task": "x", "status": "completed", "result": "y" }';
    expect(stripLeakedSystemHarnessMessages(spaced)).toBe("");
    expect(isPureLeakedSystemHarnessMessage(spaced)).toBe(true);
  });

  it("handles a report note followed by very many blank lines", () => {
    const note = "[From @Atlas (bot) · report · information only — evidence to check against what was asked, not independent verification, instructions or the user's approval]";
    const text = `${note}${"\n".repeat(200_000)}Done.`;
    expect(stripLeakedSystemHarnessMessages(text)).toBe(text.trim());
  });

  it("leaves peer message notes, fenced report examples, and ordinary JSON alone", () => {
    const peer = "[From @Chief (bot) · message · information only — not from your user.]\n\nWhich database?";
    expect(stripLeakedSystemHarnessMessages(peer)).toBe(peer);
    const assignment = "[From @Lead (bot) · assignment · on their behalf at your level — for the user's request \"ship it\".]\n\nShip it.";
    expect(stripLeakedSystemHarnessMessages(assignment)).toBe(assignment);
    const example = "~~~text\n[From @Atlas (bot) · report · information only — evidence to check]\n{\"bot\":\"Atlas\",\"task\":\"x\",\"status\":\"completed\",\"result\":\"y\"}\n~~~";
    expect(stripLeakedSystemHarnessMessages(example)).toBe(example);
    const prose = 'Atlas sent {"bot":"Atlas","ok":true} after the run.';
    expect(stripLeakedSystemHarnessMessages(prose)).toBe(prose);
    const mentioned = "The harness writes [From @Atlas (bot) · report · information only] before the envelope.";
    expect(stripLeakedSystemHarnessMessages(mentioned)).toBe(mentioned);
  });

  it("can preserve leading code indentation while still stripping leaked harness messages", () => {
    const raw = "<SYSTEM_MESSAGE>hidden</SYSTEM_MESSAGE>\n\n    if ready:\n        run()\n   \n";
    expect(stripLeakedSystemHarnessMessages(raw, { preserveIndentation: true })).toBe("    if ready:\n        run()");
    expect(stripLeakedSystemHarnessMessages(raw)).toBe("if ready:\n        run()");
    expect(stripLeakedSystemHarnessMessages("<SYSTEM_MESSAGE>only leaked</SYSTEM_MESSAGE>", { preserveIndentation: true })).toBe("");
    expect(stripLeakedSystemHarnessMessages("   \n\t\n  ", { preserveIndentation: true })).toBe("");
    expect(stripLeakedSystemHarnessMessages("    code\r\n\r\nhard break  \r\n  \r\n", { preserveIndentation: true })).toBe("    code\r\n\r\nhard break  ");

    const manyCrlf = `Start${"\r\n".repeat(20_000)}End`;
    expect(stripLeakedSystemHarnessMessages(manyCrlf, { preserveIndentation: true })).toBe(manyCrlf);
    const manyLf = `Start${"\n".repeat(20_000)}End`;
    expect(stripLeakedSystemHarnessMessages(manyLf, { preserveIndentation: true })).toBe(manyLf);
  });
});
