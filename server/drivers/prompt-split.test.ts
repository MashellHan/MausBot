import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  deletePromptSplitReceipt,
  promptHalves,
  promptSplitFingerprints,
  readPromptSplitReceipt,
  ROSTER_CONTEXT_CLEARED_NOTE,
  rosterContextNote,
  splitSessionNote,
  splitSessionPrompt,
  stripAvailabilityVolatileNoise,
  VOLATILE_CONTEXT_CLEARED_NOTE,
  VOLATILE_SECTION_DIFF_NOTE_PREFIX,
  volatileContextNote,
  withContextNote,
  writePromptSplitReceipt,
} from "./prompt-split.ts";
import type { PromptSplitReceipt } from "./prompt-split.ts";
import { teammateAvailabilityPrompt } from "../peer-roster.ts";

describe("promptHalves", () => {
  it("reads the split only when a turn carries both halves", () => {
    expect(promptHalves({ system: "all", systemStable: "keep", systemVolatile: "swap" })).toEqual({
      stable: "keep",
      volatile: "swap",
    });
    expect(promptHalves({ system: "all" })).toEqual({ stable: null, volatile: "" });
    expect(promptHalves({ system: "all", systemStable: "keep" })).toEqual({ stable: null, volatile: "" });
    expect(promptHalves({ system: "all", systemVolatile: "swap" })).toEqual({ stable: null, volatile: "" });
  });
});

describe("volatileContextNote", () => {
  it("labels the current copy, announces a clearing, and stays quiet for never-set halves", () => {
    expect(volatileContextNote("Memory: likes quiet hours.", false))
      .toBe("Context from OpenMausBot updated since this conversation started; it replaces any earlier copy:\n\nMemory: likes quiet hours.");
    expect(volatileContextNote("  ", true)).toContain("have been cleared");
    expect(volatileContextNote("", false)).toBe("");
  });
});

describe("withContextNote", () => {
  it("prepends the note, keeps bare text bare, and passes through empty notes", () => {
    expect(withContextNote("note", "text")).toBe("note\n\ntext");
    expect(withContextNote("note", "")).toBe("note");
    expect(withContextNote("", "text")).toBe("text");
  });
});

describe("prompt-split receipts", () => {
  it("round-trips the halves a native session last carried", () => {
    const scope = "test-driver";
    const key = randomUUID();
    expect(readPromptSplitReceipt(scope, key)).toBeNull();
    const receipt = promptSplitFingerprints("stable rules", "memory");
    writePromptSplitReceipt(scope, key, receipt);
    expect(readPromptSplitReceipt(scope, key)).toEqual(receipt);
    expect(readPromptSplitReceipt(scope, randomUUID())).toBeNull();
  });

  it("round-trips the re-anchor turn counter and drops receipts on demand", () => {
    const scope = "test-driver";
    const key = randomUUID();
    const receipt = { ...promptSplitFingerprints("stable rules", "memory"), turnsSinceFull: 4 };
    writePromptSplitReceipt(scope, key, receipt);
    expect(readPromptSplitReceipt(scope, key)).toEqual(receipt);
    deletePromptSplitReceipt(scope, key);
    expect(readPromptSplitReceipt(scope, key)).toBeNull();
    deletePromptSplitReceipt(scope, key);
    deletePromptSplitReceipt(scope, randomUUID());
  });

  it("round-trips the last reported context size and drops invalid values", () => {
    const scope = "test-driver";
    const key = randomUUID();
    const receipt = { ...promptSplitFingerprints("stable rules", "memory"), lastUsed: 167218 };
    writePromptSplitReceipt(scope, key, receipt);
    expect(readPromptSplitReceipt(scope, key)).toEqual(receipt);
    for (const invalid of [0, -4096, "167218", null, undefined]) {
      writePromptSplitReceipt(scope, key, { ...receipt, lastUsed: invalid } as unknown as PromptSplitReceipt);
      expect(readPromptSplitReceipt(scope, key)?.lastUsed).toBeUndefined();
    }
    deletePromptSplitReceipt(scope, key);
  });

  it("retains the context high-water mark separately from the final report", () => {
    const scope = "test-driver";
    const key = randomUUID();
    const receipt = { ...promptSplitFingerprints("stable rules", "memory"), lastUsed: 75000, peakUsed: 100000 };
    writePromptSplitReceipt(scope, key, receipt);
    expect(readPromptSplitReceipt(scope, key)).toEqual(receipt);
    for (const invalid of [0, -4096, "100000", null, undefined]) {
      writePromptSplitReceipt(scope, key, { ...receipt, peakUsed: invalid } as unknown as PromptSplitReceipt);
      expect(readPromptSplitReceipt(scope, key)?.peakUsed).toBeUndefined();
    }
    deletePromptSplitReceipt(scope, key);
  });
});

describe("splitSessionPrompt", () => {
  const fullSystem = "stable rules.\n\nmemory";

  it("delivers the full prompt to an untracked session, then sends later turns bare", () => {
    const first = splitSessionPrompt("stable rules.", "memory", null, fullSystem, "first");
    expect(first.text).toBe(fullSystem + "\n\nfirst");
    const second = splitSessionPrompt("stable rules.", "memory", first.receipt, fullSystem, "second");
    expect(second.text).toBe("second");
  });

  it("rides a changed volatile half as a labelled note", () => {
    const first = splitSessionPrompt("stable rules.", "memory", null, fullSystem, "first");
    const second = splitSessionPrompt("stable rules.", "moved to Toronto", first.receipt, fullSystem, "second");
    expect(second.text).toBe(
      "Context from OpenMausBot updated since this conversation started; it replaces any earlier copy:\n\nmoved to Toronto\n\nsecond",
    );
  });

  it("announces a cleared volatile half once", () => {
    const first = splitSessionPrompt("stable rules.", "memory", null, fullSystem, "first");
    const cleared = splitSessionPrompt("stable rules.", "", first.receipt, fullSystem, "cleared");
    expect(cleared.text).toContain("have been cleared");
    const still = splitSessionPrompt("stable rules.", "", cleared.receipt, fullSystem, "still");
    expect(still.text).toBe("still");
  });

  it("redelivers an unchanged volatile half on a turn that carries its own mention context", () => {
    const first = splitSessionPrompt("stable rules.", "Tagged: @Testy", null, fullSystem, "first");
    const untagged = splitSessionPrompt("stable rules.", "Tagged: @Testy", first.receipt, fullSystem, "untagged");
    expect(untagged.text).toBe("untagged");
    const tagged = splitSessionPrompt("stable rules.", "Tagged: @Testy", first.receipt, fullSystem, "tagged", true);
    expect(tagged.text).toContain("replaces any earlier copy");
    expect(tagged.text).toContain("Tagged: @Testy");
    expect(tagged.text.endsWith("tagged")).toBe(true);
  });

  it("re-delivers the full prompt when the stable half changes", () => {
    const first = splitSessionPrompt("old rules.", "memory", null, fullSystem, "first");
    const second = splitSessionPrompt("new rules.", "memory", first.receipt, "new rules.\n\nmemory", "second");
    expect(second.text).toBe("new rules.\n\nmemory\n\nsecond");
  });

  it("re-anchors the full prompt after the requested run of bare turns", () => {
    let state = splitSessionPrompt("stable rules.", "memory", null, fullSystem, "first", false, 3);
    expect(state.text).toBe(fullSystem + "\n\nfirst");
    expect(state.receipt.turnsSinceFull).toBe(0);
    state = splitSessionPrompt("stable rules.", "memory", state.receipt, fullSystem, "second", false, 3);
    expect(state.text).toBe("second");
    state = splitSessionPrompt("stable rules.", "memory", state.receipt, fullSystem, "third", false, 3);
    expect(state.text).toBe("third");
    state = splitSessionPrompt("stable rules.", "memory", state.receipt, fullSystem, "fourth", false, 3);
    expect(state.text).toBe("fourth");
    state = splitSessionPrompt("stable rules.", "memory", state.receipt, fullSystem, "fifth", false, 3);
    expect(state.text).toBe(fullSystem + "\n\nfifth");
    expect(state.receipt.turnsSinceFull).toBe(0);
    state = splitSessionPrompt("stable rules.", "memory", state.receipt, fullSystem, "sixth", false, 3);
    expect(state.text).toBe("sixth");
  });

  it("never re-anchors unless the caller opts in", () => {
    let state = splitSessionPrompt("stable rules.", "memory", null, fullSystem, "first");
    for (let turn = 2; turn <= 20; turn++) {
      state = splitSessionPrompt("stable rules.", "memory", state.receipt, fullSystem, "turn " + turn);
      expect(state.text).toBe("turn " + turn);
    }
  });

  it("counts a legacy receipt without a turn counter from zero", () => {
    const legacy = promptSplitFingerprints("stable rules.", "memory");
    let state = splitSessionPrompt("stable rules.", "memory", legacy, fullSystem, "first", false, 1);
    expect(state.text).toBe("first");
    state = splitSessionPrompt("stable rules.", "memory", state.receipt, fullSystem, "second", false, 1);
    expect(state.text).toBe(fullSystem + "\n\nsecond");
  });

  it("skips resending the volatile note on ACP turns when only team availability changed", () => {
    const busy = teammateAvailabilityPrompt([{ id: "b1", name: "Ada", busy: true }]);
    const free = teammateAvailabilityPrompt([{ id: "b1", name: "Ada", busy: false }]);
    const stable = "stable rules.";
    const v1 = `${busy}Memory: likes quiet hours.`;
    const v2 = `${free}Memory: likes quiet hours.`;
    const first = splitSessionPrompt(stable, v1, null, `${stable}\n\n${v1}`, "first", false, 8, { ignoreAvailabilityJitter: true });
    expect(first.text).toContain("Team availability");
    // Only availability flipped: non-mention turn sends bare user text, zero volatile note overhead.
    const second = splitSessionPrompt(stable, v2, first.receipt, `${stable}\n\n${v2}`, "follow-up", false, 8, { ignoreAvailabilityJitter: true });
    expect(second.text).toBe("follow-up");
    // Mention turns still deliver the current volatile context.
    const mention = splitSessionPrompt(stable, v2, first.receipt, `${stable}\n\n${v2}`, "tag @Ada", true, 8, { ignoreAvailabilityJitter: true });
    expect(mention.text).toContain("replaces any earlier copy");
    expect(mention.text).toContain("every teammate is available");
    // Meaningful volatile change still triggers a volatile update note.
    const v3 = `${free}Memory: moved to Tokyo.`;
    const third = splitSessionPrompt(stable, v3, second.receipt, `${stable}\n\n${v3}`, "where now?", false, 8, { ignoreAvailabilityJitter: true });
    expect(third.text).toContain("Memory: moved to Tokyo.");
    expect(stripAvailabilityVolatileNoise(v1)).toBe("Memory: likes quiet hours.");
  });
});

describe("splitSessionNote", () => {
  it("sends the whole volatile half where the full prompt would go, then only its changes", () => {
    const first = splitSessionNote("stable rules.", "memory", null);
    expect(first.note).toBe(volatileContextNote("memory", false));
    const same = splitSessionNote("stable rules.", "memory", first.receipt);
    expect(same.note).toBe("");
    const moved = splitSessionNote("stable rules.", "moved to Toronto", same.receipt);
    expect(moved.note).toBe(volatileContextNote("moved to Toronto", true));
    const revised = splitSessionNote("revised rules.", "moved to Toronto", moved.receipt);
    expect(revised.note).toBe(volatileContextNote("moved to Toronto", false));
    expect(revised.receipt.turnsSinceFull).toBe(0);
  });

  it("keeps the receipt splitSessionPrompt would keep, so a session can move between the two", () => {
    const previous = splitSessionPrompt("stable rules.", "memory", null, "stable rules.\n\nmemory", "first").receipt;
    expect(splitSessionNote("stable rules.", "memory", previous, true, 8))
      .toEqual({ note: volatileContextNote("memory", true), receipt: splitSessionPrompt("stable rules.", "memory", previous, "", "", true, 8).receipt });
  });

  it("has no note for a session with no volatile half", () => {
    expect(splitSessionNote("stable rules.", "", null).note).toBe("");
  });

  it("tracks team roster changes in the note without resetting the stable turn counter", () => {
    const first = splitSessionNote("stable rules.", "memory", null, false, 8, "Team: Alice");
    expect(first.note).toBe(`${volatileContextNote("memory", false)}\n\n${rosterContextNote("Team: Alice", false)}`);
    expect(first.receipt.roster).toBeTypeOf("string");

    const same = splitSessionNote("stable rules.", "memory", first.receipt, false, 8, "Team: Alice");
    expect(same.note).toBe("");
    expect(same.receipt.turnsSinceFull).toBe(1);

    const added = splitSessionNote("stable rules.", "memory", same.receipt, false, 8, "Team: Alice, Bob");
    expect(added.note).toBe(rosterContextNote("Team: Alice, Bob", true));
    expect(added.receipt.turnsSinceFull).toBe(2);

    const cleared = splitSessionNote("stable rules.", "memory", added.receipt, false, 8, "");
    expect(cleared.note).toBe(ROSTER_CONTEXT_CLEARED_NOTE);
    expect(cleared.receipt.turnsSinceFull).toBe(3);

    const stillCleared = splitSessionNote("stable rules.", "memory", cleared.receipt, false, 8, "");
    expect(stillCleared.note).toBe("");

    const revised = splitSessionNote("revised rules.", "memory", added.receipt, false, 8, "Team: Alice, Bob");
    expect(revised.note).toBe(`${volatileContextNote("memory", true)}\n\n${rosterContextNote("Team: Alice, Bob", true)}`);
    expect(revised.receipt.turnsSinceFull).toBe(0);
  });

  it("round-trips the roster fingerprint on receipts and tolerates legacy receipts without one", () => {
    const scope = "test-driver";
    const key = randomUUID();
    const saved = splitSessionNote("stable rules.", "", null, false, 0, "Team: Alice").receipt;
    writePromptSplitReceipt(scope, key, saved);
    expect(readPromptSplitReceipt(scope, key)).toEqual(saved);
    deletePromptSplitReceipt(scope, key);

    const legacy = promptSplitFingerprints("stable rules.", "memory");
    const upgraded = splitSessionNote("stable rules.", "memory", legacy, false, 0, "Team: Alice");
    expect(upgraded.note).toBe(rosterContextNote("Team: Alice", false));
    expect(splitSessionNote("stable rules.", "memory", legacy, false, 0, "").note).toBe("");
  });

  it("reanchors the roster and volatile context after the configured number of turns", () => {
    let previous = splitSessionNote("rules", "memory", null, false, 2, "Team: Alice").receipt;
    for (let i = 0; i < 2; i++) {
      const next = splitSessionNote("rules", "memory", previous, false, 2, "Team: Alice");
      expect(next.note).toBe("");
      previous = next.receipt;
    }
    const reanchored = splitSessionNote("rules", "memory", previous, false, 2, "Team: Alice");
    expect(reanchored.note).toBe(`${volatileContextNote("memory", true)}\n\n${rosterContextNote("Team: Alice", true)}`);
    expect(reanchored.receipt.turnsSinceFull).toBe(0);
  });

  it("retains the last roster fingerprint when an intermediate turn omits the roster", () => {
    const first = splitSessionNote("rules", "memory", null, false, 0, "Team: Alice");
    const omitted = splitSessionNote("rules", "memory", first.receipt);
    expect(omitted.note).toBe("");
    expect(omitted.receipt.roster).toBe(first.receipt.roster);
    const cleared = splitSessionNote("rules", "memory", omitted.receipt, false, 0, "");
    expect(cleared.note).toBe(ROSTER_CONTEXT_CLEARED_NOTE);
  });
});

it("tells a session that holds the stable half that the volatile half was cleared when a changed stable half resends it empty", () => {
  const previous = promptSplitFingerprints("stable one", "the open task");
  expect(splitSessionNote("stable two", "", previous).note).toContain("have been cleared");
  expect(splitSessionNote("stable two", "", promptSplitFingerprints("stable one", "")).note).toBe("");
});

describe("per-section volatile diffing", () => {
  const memory = { id: "memory", label: "Memory", text: "Memory:\n" + "m".repeat(23_683) };
  const files = { id: "files", label: "Files", text: "Files:\n" + "f".repeat(4_678) };
  const outstandingA = { id: "outstanding", label: "Outstanding work", text: "Outstanding:\n- check build\n" + "o".repeat(572) };
  const outstandingB = { id: "outstanding", label: "Outstanding work", text: "Outstanding:\n- check build\n- ship fix\n" + "o".repeat(561) };
  const skill = { id: "skill-instructions", label: "Skill instructions", text: "Skill instructions:\n" + "s".repeat(880) };
  const join = (list: ReadonlyArray<{ text: string }>) => list.map((s) => s.text).join("");

  it("drops per-turn volatile resend from ~30KB to <1.5KB when only outstanding or skill-instructions changes", () => {
    const baseSections = [memory, files, outstandingA];
    const first = splitSessionNote("stable", join(baseSections), null, false, 24, undefined, { volatileSections: baseSections });
    const fullBytes = Buffer.byteLength(first.note, "utf8");
    expect(fullBytes).toBeGreaterThan(28_500);

    // Identical sections -> 0 bytes.
    const same = splitSessionNote("stable", join(baseSections), first.receipt, false, 24, undefined, { volatileSections: baseSections });
    expect(same.note).toBe("");

    // Only outstanding changes -> memory (23.7KB) and files (4.7KB) are NOT resent.
    const updatedSections = [memory, files, outstandingB];
    const edited = splitSessionNote("stable", join(updatedSections), same.receipt, false, 24, undefined, { volatileSections: updatedSections });
    expect(edited.note).toContain(VOLATILE_SECTION_DIFF_NOTE_PREFIX);
    expect(edited.note).toContain("ship fix");
    expect(edited.note).not.toContain("m".repeat(100));
    expect(edited.note).not.toContain("f".repeat(100));
    expect(Buffer.byteLength(edited.note, "utf8")).toBeLessThan(1_500);

    // Mounting skill-instructions sends only the newly added section.
    const withSkill = [memory, files, outstandingB, skill];
    const mounted = splitSessionNote("stable", join(withSkill), edited.receipt, false, 24, undefined, { volatileSections: withSkill });
    expect(mounted.note).toContain("Skill instructions:");
    expect(mounted.note).not.toContain("ship fix");
    expect(mounted.note).not.toContain("m".repeat(100));
    expect(Buffer.byteLength(mounted.note, "utf8")).toBeLessThan(1_500);

    // Unmounting skill-instructions emits a compact cleared notice, never resending memory/files.
    const unmounted = splitSessionNote("stable", join(updatedSections), mounted.receipt, false, 24, undefined, { volatileSections: updatedSections });
    expect(unmounted.note).toContain('The earlier "Skill instructions" context note no longer applies and has been cleared.');
    expect(unmounted.note).not.toContain("m".repeat(100));
    expect(Buffer.byteLength(unmounted.note, "utf8")).toBeLessThan(500);
  });

  it("handles full clear, mentionTurn without resending memory, availability jitter, and legacy receipt upgrade", () => {
    const busy = { id: "availability", label: "Team availability", text: teammateAvailabilityPrompt([{ id: "b1", name: "Ada", busy: true }]) };
    const free = { id: "availability", label: "Team availability", text: teammateAvailabilityPrompt([{ id: "b1", name: "Ada", busy: false }]) };
    const mentions = { id: "mentions", label: "Mentions", text: "Tagged: @Ada" };
    const initial = [memory, mentions, busy];
    const first = splitSessionNote("stable", join(initial), null, false, 24, undefined, {
      ignoreAvailabilityJitter: true, volatileSections: initial,
    });

    // Only availability flipped -> 0 bytes.
    const flipped = [memory, mentions, free];
    const jitter = splitSessionNote("stable", join(flipped), first.receipt, false, 24, undefined, {
      ignoreAvailabilityJitter: true, volatileSections: flipped,
    });
    expect(jitter.note).toBe("");

    // mentionTurn=true forces only mentions to resend, keeping 23.7KB memory omitted.
    const mention = splitSessionNote("stable", join(flipped), jitter.receipt, true, 24, undefined, {
      ignoreAvailabilityJitter: true, volatileSections: flipped,
    });
    expect(mention.note).toContain("Tagged: @Ada");
    expect(mention.note).not.toContain("m".repeat(100));
    expect(Buffer.byteLength(mention.note, "utf8")).toBeLessThan(500);

    // Clearing all non-ignored sections emits VOLATILE_CONTEXT_CLEARED_NOTE once.
    const cleared = splitSessionNote("stable", free.text, mention.receipt, false, 24, undefined, {
      ignoreAvailabilityJitter: true, volatileSections: [free],
    });
    expect(cleared.note).toBe(VOLATILE_CONTEXT_CLEARED_NOTE);
    const stillCleared = splitSessionNote("stable", free.text, cleared.receipt, false, 24, undefined, {
      ignoreAvailabilityJitter: true, volatileSections: [free],
    });
    expect(stillCleared.note).toBe("");

    // Legacy receipt without volatileSections falls back safely and writes section digests for subsequent turns.
    const legacy = promptSplitFingerprints("stable", join([memory, outstandingA]));
    const upgraded = splitSessionNote("stable", join([memory, outstandingB]), legacy, false, 24, undefined, {
      volatileSections: [memory, outstandingB],
    });
    expect(upgraded.note).toContain("replaces any earlier copy");
    expect(upgraded.receipt.volatileSections).toHaveProperty("memory");
    expect(upgraded.receipt.volatileSections).toHaveProperty("outstanding");

    // Round-trip volatileSections/volatileLabels via disk receipt and drop malformed maps.
    const scope = "test-driver", key = randomUUID();
    writePromptSplitReceipt(scope, key, upgraded.receipt);
    expect(readPromptSplitReceipt(scope, key)).toEqual(upgraded.receipt);
    writePromptSplitReceipt(scope, key, { ...upgraded.receipt, volatileSections: { memory: 123 } } as unknown as PromptSplitReceipt);
    expect(readPromptSplitReceipt(scope, key)?.volatileSections).toBeUndefined();
    deletePromptSplitReceipt(scope, key);
  });
});
