import { describe, expect, it, vi } from "vitest";

import { BOT_PROFILE_LIMITS } from "../../shared/bot-profile.ts";
import { TOOL_GROUPS, type ToolGroup } from "../../shared/tool-groups.ts";
import { MAUS_COLOR_NAMES } from "../../shared/wire.ts";
import type { BotRecord } from "../store.ts";
import { botEntries } from "./registry-bots.ts";
import { display, type RegistryDeps, type SettingEntry, type WritableEntry, type WritableSpec } from "./registry.ts";

type BotDeps = Pick<RegistryDeps, "bots" | "engines" | "patchBot">;

function makeBot(fields: Partial<BotRecord> & { id: string; name: string }): BotRecord {
  return {
    color: MAUS_COLOR_NAMES[0],
    approvalMode: "ask",
    modelSelection: { instanceId: "claude-1", model: "claude-sonnet-4" },
    ...fields,
  } as BotRecord;
}

function makeHarness(initial: {
  bots?: BotRecord[];
  engines?: Array<{ instanceId: string; name: string; working: boolean }>;
  patchResult?: string | null;
} = {}) {
  let currentBots: BotRecord[] = initial.bots ?? [];
  let currentEngines = initial.engines ?? [{ instanceId: "claude-1", name: "Claude", working: true }];
  let nextPatchResult: string | null = initial.patchResult ?? null;

  const patchBot = vi.fn(async (_botId: string, _body: Record<string, unknown>): Promise<string | null> => nextPatchResult);

  const deps: BotDeps = {
    bots: () => currentBots,
    engines: () => currentEngines,
    patchBot,
  };

  const writable = (spec: WritableSpec): SettingEntry => ({
    ...spec,
    tier: spec.tier ?? "safe",
    read: spec.read ?? (() => display((spec.current as () => unknown)())),
    current: spec.current as WritableEntry["current"],
    write: spec.write as WritableEntry["write"],
    ...(spec.describe ? { describe: spec.describe as WritableEntry["describe"] } : {}),
  });

  const entries = botEntries(deps, writable);
  const byId = new Map<string, WritableEntry>();
  for (const entry of entries) {
    if (entry.tier === "safe" || entry.tier === "confirm") {
      byId.set(entry.id, entry);
    }
  }

  return {
    entries,
    byId,
    get(id: string): WritableEntry {
      const entry = byId.get(id);
      if (!entry) throw new Error(`Missing bot entry: ${id}`);
      return entry;
    },
    setBots(next: BotRecord[]) {
      currentBots = next;
    },
    setEngines(next: Array<{ instanceId: string; name: string; working: boolean }>) {
      currentEngines = next;
    },
    setPatchResult(result: string | null) {
      nextPatchResult = result;
    },
    patchBot,
  };
}

describe("botEntries", () => {
  it("registers all 8 unique writable bot entries with metadata", () => {
    const h = makeHarness();
    const ids = h.entries.map((entry) => entry.id);

    expect(ids).toEqual([
      "bots.approvalModes",
      "bots.name",
      "bots.color",
      "bots.model",
      "bots.archived",
      "sidebar.showHelper",
      "bots.tools",
      "bots.settings",
    ]);
    expect(new Set(ids).size).toBe(8);
    for (const entry of h.entries) {
      expect(entry.label.length).toBeGreaterThan(0);
      expect(entry.help.length).toBeGreaterThan(0);
      expect(entry.where.length).toBeGreaterThan(0);
      expect(entry.synonyms.length).toBeGreaterThan(0);
      expect(entry.tier).toBe("safe");
    }
  });

  describe("bots.approvalModes", () => {
    it("reads approval labels across all bots including custom and legacy autoApprove", () => {
      const h = makeHarness({
        bots: [
          makeBot({ id: "b1", name: "Ada", approvalMode: "ask" }),
          makeBot({ id: "b2", name: "Bea", approvalMode: "edits" }),
          makeBot({ id: "b3", name: "Cal", approvalMode: undefined, autoApprove: true }),
          makeBot({ id: "b4", name: "Dot", approvalMode: "full" }),
          makeBot({ id: "b5", name: "Eve", approvalMode: "custom" }),
        ],
      });
      const entry = h.get("bots.approvalModes");

      expect(entry.read()).toBe(
        "Ada: Ask for approval; Bea: Auto-accept edits; Cal: Approve for me; Dot: Full access; Eve: Custom",
      );
    });

    it("validates botId and mode, and rejects secret-named fields", () => {
      const h = makeHarness();
      const entry = h.get("bots.approvalModes");

      expect(entry.value.safeParse({ botId: "bot-1", mode: "edits" }).success).toBe(true);
      expect(entry.value.safeParse({ botId: "bad id!", mode: "ask" }).success).toBe(false);
      expect(entry.value.safeParse({ botId: "bot-1", mode: "custom" }).success).toBe(false);
      expect(entry.value.safeParse({ botId: "bot-1", mode: "ask", extra: true }).success).toBe(false);
      expect(entry.value.safeParse({ botId: "bot-1", mode: "ask", apiKey: "secret" }).success).toBe(false);
    });

    it("describes lowering changes and refuses raising approval mode, missing bots, custom approval, and auto on local desktop", () => {
      const h = makeHarness({
        bots: [
          makeBot({ id: "b1", name: "Ada", approvalMode: "full" }),
          makeBot({ id: "b2", name: "CustomBot", approvalMode: "custom" }),
          makeBot({ id: "b3", name: "LocalBot", approvalMode: "full", computer: "local" }),
          makeBot({ id: "b4", name: "Clive", approvalMode: "ask" }),
        ],
      });
      const entry = h.get("bots.approvalModes");

      expect(entry.describe?.({ botId: "missing", mode: "full" })).toEqual({
        refusal: "No bot has the id missing. Use list_bots for the ids.",
      });
      expect(entry.describe?.({ botId: "b2", mode: "ask" })).toEqual({
        refusal:
          "CustomBot is on Custom approval, which is changed only in the desktop app, in CustomBot's Settings. Tell the user where.",
      });
      expect(entry.describe?.({ botId: "b3", mode: "auto" })).toEqual({
        refusal:
          "Approve for me while LocalBot uses this computer's own desktop needs a warning only LocalBot's Settings shows. Tell the user to choose it there.",
      });
      expect(entry.describe?.({ botId: "b4", mode: "full" })).toEqual({
        refusal: expect.stringContaining("Raising Clive's approval mode is changed only by the person"),
      });
      expect(entry.describe?.({ botId: "b4", mode: "edits" })).toEqual({
        refusal: expect.stringContaining("Raising Clive's approval mode is changed only by the person"),
      });
      expect(entry.describe?.({ botId: "b4", mode: "auto" })).toEqual({
        refusal: expect.stringContaining("Raising Clive's approval mode is changed only by the person"),
      });
      expect(entry.describe?.({ botId: "b1", mode: "ask" })).toEqual({
        change: "Make Ada ask you before each command or file change (Ask for approval)",
      });
      expect(entry.describe?.({ botId: "b1", mode: "edits" })).toEqual({
        change: "Let Ada edit files without asking; other actions still ask you (Auto-accept edits)",
      });
      expect(entry.describe?.({ botId: "b1", mode: "auto" })).toEqual({
        change: "Let Ada's engine approve routine actions and ask you about the rest (Approve for me)",
      });
      expect(entry.describe?.({ botId: "b1", mode: "full" })).toEqual({
        change: "Let Ada act without asking (Full access)",
      });
    });

    it("returns current mode for Undo and writes patchBot with applyToAllThreads", async () => {
      const h = makeHarness({
        bots: [makeBot({ id: "b1", name: "Ada", approvalMode: "edits" })],
      });
      const entry = h.get("bots.approvalModes");

      expect(entry.current({ botId: "missing", mode: "full" })).toBeUndefined();
      expect(entry.current({ botId: "b1", mode: "full" })).toEqual({ botId: "b1", mode: "edits" });

      await expect(entry.write({ botId: "missing", mode: "full" })).resolves.toBe(
        "No bot has the id missing. Use list_bots for the ids.",
      );
      await expect(entry.write({ botId: "b1", mode: "full" })).resolves.toBeNull();
      expect(h.patchBot).toHaveBeenCalledWith("b1", { approvalMode: "full", applyToAllThreads: true });
    });
  });

  describe("bots.name", () => {
    it("trims valid names and rejects empty, overlong, or unknown fields", () => {
      const h = makeHarness();
      const entry = h.get("bots.name");

      expect(entry.value.parse({ botId: "b1", name: "  Nova  " })).toEqual({ botId: "b1", name: "Nova" });
      expect(entry.value.safeParse({ botId: "b1", name: "   " }).success).toBe(false);
      expect(entry.value.safeParse({ botId: "b1", name: "x".repeat(BOT_PROFILE_LIMITS.name + 1) }).success).toBe(false);
      expect(entry.value.safeParse({ botId: "b1", name: "Nova", token: "abc" }).success).toBe(false);
    });

    it("reads, describes, captures current, and writes name patches", async () => {
      const h = makeHarness({ bots: [makeBot({ id: "b1", name: "Ada" })] });
      const entry = h.get("bots.name");

      expect(entry.read()).toBe("Ada: Ada");
      expect(entry.current({ botId: "b1", name: "Nova" })).toEqual({ botId: "b1", name: "Ada" });
      expect(entry.current({ botId: "missing", name: "Nova" })).toBeUndefined();
      expect(entry.describe?.({ botId: "b1", name: "Nova" })).toEqual({ change: 'Rename Ada to "Nova"' });
      expect(entry.describe?.({ botId: "missing", name: "Nova" })).toEqual({
        refusal: "No bot has the id missing. Use list_bots for the ids.",
      });

      await expect(entry.write({ botId: "b1", name: "Nova" })).resolves.toBeNull();
      expect(h.patchBot).toHaveBeenCalledWith("b1", { name: "Nova" });
    });
  });

  describe("bots.color", () => {
    it("validates color against MAUS_COLOR_NAMES and writes color patches", async () => {
      const chosen = MAUS_COLOR_NAMES[1] ?? MAUS_COLOR_NAMES[0];
      const h = makeHarness({ bots: [makeBot({ id: "b1", name: "Ada", color: MAUS_COLOR_NAMES[0] })] });
      const entry = h.get("bots.color");

      expect(entry.value.safeParse({ botId: "b1", color: chosen }).success).toBe(true);
      expect(entry.value.safeParse({ botId: "b1", color: "not-a-color" }).success).toBe(false);
      expect(entry.read()).toBe(`Ada: ${MAUS_COLOR_NAMES[0]}`);
      expect(entry.current({ botId: "b1", color: chosen })).toEqual({ botId: "b1", color: MAUS_COLOR_NAMES[0] });
      expect(entry.describe?.({ botId: "b1", color: chosen })).toEqual({ change: `Make Ada ${chosen}` });

      await expect(entry.write({ botId: "b1", color: chosen })).resolves.toBeNull();
      expect(h.patchBot).toHaveBeenCalledWith("b1", { color: chosen });
    });
  });

  describe("bots.model", () => {
    it("allows contextWindowTokens while rejecting other secret-like keys and conflicting reasoning options", () => {
      const h = makeHarness();
      const entry = h.get("bots.model");

      expect(
        entry.value.safeParse({
          botId: "b1",
          instanceId: "claude-1",
          model: "claude-sonnet-4",
          effort: "high",
          contextWindowTokens: 200_000,
        }).success,
      ).toBe(true);

      expect(
        entry.value.safeParse({
          botId: "b1",
          instanceId: "claude-1",
          model: "claude-sonnet-4",
          effort: "high",
          variant: "fast",
        }).success,
      ).toBe(false);

      expect(
        entry.value.safeParse({
          botId: "b1",
          instanceId: "claude-1",
          model: "claude-sonnet-4",
          apiKey: "sk-nope",
        }).success,
      ).toBe(false);
    });

    it("reads models, refuses unknown engines, formats reasoning and context tokens, and writes patch", async () => {
      const h = makeHarness({
        bots: [
          makeBot({
            id: "b1",
            name: "Ada",
            modelSelection: { instanceId: "claude-1", model: "claude-sonnet-4", effort: "medium" },
          }),
        ],
        engines: [{ instanceId: "openai-1", name: "OpenAI", working: true }],
      });
      const entry = h.get("bots.model");

      expect(entry.read()).toBe("Ada: claude-1 / claude-sonnet-4");
      expect(entry.current({ botId: "b1", instanceId: "openai-1", model: "gpt-5" })).toEqual({
        botId: "b1",
        instanceId: "claude-1",
        model: "claude-sonnet-4",
        effort: "medium",
      });

      expect(entry.describe?.({ botId: "b1", instanceId: "missing-engine", model: "m1" })).toEqual({
        refusal: "No engine has the id missing-engine. Use list_models for engine and model ids.",
      });
      expect(entry.describe?.({ botId: "b1", instanceId: "openai-1", model: "gpt-5" })).toEqual({
        change: "Move Ada to OpenAI, model gpt-5",
      });
      expect(
        entry.describe?.({
          botId: "b1",
          instanceId: "openai-1",
          model: "gpt-5",
          effort: "high",
          contextWindowTokens: 128_000,
        }),
      ).toEqual({
        change: "Move Ada to OpenAI, model gpt-5, high effort, 128000 context tokens",
      });
      expect(
        entry.describe?.({
          botId: "b1",
          instanceId: "openai-1",
          model: "gpt-5",
          variant: "turbo",
        }),
      ).toEqual({
        change: "Move Ada to OpenAI, model gpt-5, variant turbo",
      });

      await expect(
        entry.write({
          botId: "b1",
          instanceId: "openai-1",
          model: "gpt-5",
          effort: "high",
        }),
      ).resolves.toBeNull();
      expect(h.patchBot).toHaveBeenCalledWith("b1", {
        modelSelection: { instanceId: "openai-1", model: "gpt-5", effort: "high" },
        requireAvailableModel: true,
      });
    });
  });

  describe("bots.archived", () => {
    it("reads hidden bot names and refuses archiving defaultBot", async () => {
      const h = makeHarness({
        bots: [
          makeBot({ id: "helper", name: "MausBot", defaultBot: {} }),
          makeBot({ id: "b1", name: "Ada", hidden: true }),
          makeBot({ id: "b2", name: "Chief", chiefOfStaff: true }),
        ],
      });
      const entry = h.get("bots.archived");

      expect(entry.read()).toBe("Ada");
      expect(entry.current({ botId: "b1", archived: false })).toEqual({ botId: "b1", archived: true });
      expect(entry.current({ botId: "b2", archived: true })).toEqual({ botId: "b2", archived: false });

      expect(entry.describe?.({ botId: "helper", archived: true })).toEqual({
        refusal: "MausBot is this place's own bot and is never archived. To take it out of the sidebar use sidebar.showHelper.",
      });
      expect(entry.describe?.({ botId: "helper", archived: false })).toEqual({
        change: "Bring MausBot back to the sidebar",
      });
      expect(entry.describe?.({ botId: "b1", archived: true })).toEqual({
        change: "Archive Ada: it leaves the sidebar and keeps its chats",
      });
      expect(entry.describe?.({ botId: "b2", archived: true })).toEqual({
        change: "Archive Chief: it leaves the sidebar and keeps its chats, and stops being Chief of Staff",
      });
      expect(entry.describe?.({ botId: "b1", archived: false })).toEqual({
        change: "Bring Ada back to the sidebar",
      });

      await expect(entry.write({ botId: "b2", archived: true })).resolves.toBeNull();
      expect(h.patchBot).toHaveBeenCalledWith("b2", { hidden: true, chiefOfStaff: false });

      await expect(entry.write({ botId: "b2", archived: false })).resolves.toBeNull();
      expect(h.patchBot).toHaveBeenCalledWith("b2", { hidden: false });
    });
  });

  describe("sidebar.showHelper", () => {
    it("handles missing defaultBot and toggles sidebarHidden on the defaultBot", async () => {
      const h = makeHarness({ bots: [makeBot({ id: "b1", name: "Ada" })] });
      const entry = h.get("sidebar.showHelper");

      expect(entry.current(true)).toBeUndefined();
      expect(entry.read()).toBe("");
      expect(entry.describe?.(true)).toEqual({ refusal: "This place has no MausBot of its own." });
      await expect(entry.write(false)).resolves.toBe("This place has no MausBot of its own.");
      expect(h.patchBot).not.toHaveBeenCalled();

      h.setBots([makeBot({ id: "helper", name: "MausBot", defaultBot: {}, sidebarHidden: true })]);
      expect(entry.current(true)).toBe(false);
      expect(entry.read()).toBe("false");
      expect(entry.describe?.(true)).toEqual({ change: "Show MausBot in the sidebar" });
      expect(entry.describe?.(false)).toEqual({ change: "Take MausBot out of the sidebar; it keeps working" });

      await expect(entry.write(true)).resolves.toBeNull();
      expect(h.patchBot).toHaveBeenCalledWith("helper", { sidebarHidden: false });
    });
  });

  describe("bots.tools", () => {
    it("validates non-empty turnOff/turnOn and rejects overlapping groups", () => {
      const h = makeHarness();
      const entry = h.get("bots.tools");

      expect(entry.value.safeParse({ botId: "b1" }).success).toBe(false);
      expect(entry.value.safeParse({ botId: "b1", turnOff: [], turnOn: [] }).success).toBe(false);
      expect(entry.value.safeParse({ botId: "b1", turnOff: ["email"], turnOn: ["email"] }).success).toBe(false);
      expect(entry.value.safeParse({ botId: "b1", turnOff: ["unknown"] }).success).toBe(false);
      expect(entry.value.safeParse({ botId: "b1", turnOff: ["email"], turnOn: ["images"] }).success).toBe(true);
    });

    it("reads tool groups, describes changes, computes current, and merges toolsOff in canonical order", async () => {
      const h = makeHarness({
        bots: [
          makeBot({ id: "b1", name: "Ada" }),
          makeBot({ id: "b2", name: "Bea", toolsOff: ["email", "data"] }),
        ],
      });
      const entry = h.get("bots.tools");

      expect(entry.read()).toBe("Ada: all on; Bea: off: Data, Email");
      expect(entry.current({ botId: "b2", turnOff: ["images"] })).toEqual({
        botId: "b2",
        turnOff: ["data", "email"],
        turnOn: TOOL_GROUPS.filter((g): g is ToolGroup => g !== "data" && g !== "email"),
      });

      expect(entry.describe?.({ botId: "b1", turnOff: ["meetings", "pages"] })).toEqual({
        change: "Ada: turn off Meetings, Pages and apps",
      });
      expect(entry.describe?.({ botId: "b2", turnOn: ["data"] })).toEqual({
        change: "Bea: turn on Data",
      });
      expect(entry.describe?.({ botId: "b2", turnOff: ["images"], turnOn: ["data"] })).toEqual({
        change: "Bea: turn off Images; turn on Data",
      });

      await expect(entry.write({ botId: "b2", turnOff: ["meetings"], turnOn: ["data"] })).resolves.toBeNull();
      expect(h.patchBot).toHaveBeenCalledWith("b2", { toolsOff: ["meetings", "email"] });
    });
  });

  describe("bots.settings", () => {
    it("requires at least one setting besides botId and rejects invalid field values", () => {
      const h = makeHarness();
      const entry = h.get("bots.settings");

      expect(entry.read()).toBe("use get on a bot's own fields through list_bots");
      expect(entry.value.safeParse({ botId: "b1" }).success).toBe(false);
      expect(entry.value.safeParse({ botId: "b1", replyStyle: "casual" }).success).toBe(false);
      expect(entry.value.safeParse({ botId: "b1", computer: "invalid" }).success).toBe(false);
      expect(entry.value.safeParse({ botId: "b1", soul: "x".repeat(4001) }).success).toBe(false);
      expect(entry.value.safeParse({ botId: "b1", title: "Lead", cacheKeepWarm: null }).success).toBe(true);
    });

    it("describes all formatting branches including truncated soul, onOff, and computer labels", () => {
      const h = makeHarness({ bots: [makeBot({ id: "b1", name: "Ada" })] });
      const entry = h.get("bots.settings");
      const longSoul = "s".repeat(130);

      expect(entry.describe?.({ botId: "missing", title: "Lead" })).toEqual({
        refusal: "No bot has the id missing. Use list_bots for the ids.",
      });

      expect(
        entry.describe?.({
          botId: "b1",
          title: "Chief",
          soul: longSoul,
          notifications: false,
          cacheKeepWarm: null,
          speakReplies: true,
          replyStyle: "conversational",
          voice: "alloy",
          computer: "vm",
        }),
      ).toEqual({
        change:
          `Ada: title "Chief"; instructions "${"s".repeat(120)}…"; notifications off; keeping its cache warm follow the app's setting; spoken replies on; reply style conversational; voice alloy; computer use a private desktop on this computer`,
      });

      expect(entry.describe?.({ botId: "b1", soul: "short", computer: "auto" })).toEqual({
        change: 'Ada: instructions "short"; computer pick its own computer',
      });
    });

    it("computes current defaults only for requested fields and maps computer='auto' to null on write", async () => {
      const h = makeHarness({
        bots: [
          makeBot({
            id: "b1",
            name: "Ada",
            notifications: false,
            speakReplies: true,
            computer: "cloud",
          }),
        ],
      });
      const entry = h.get("bots.settings");

      expect(
        entry.current({
          botId: "b1",
          title: "New",
          description: "Desc",
          soul: "Soul",
          notifications: true,
          speakReplies: false,
          replyStyle: "conversational",
          voice: "nova",
          voiceNotes: false,
          voiceNoteEveryReply: true,
          memoryEnabled: false,
          memoryUpkeep: false,
          helperModel: false,
          browser: false,
          recordBrowserSteps: true,
          composio: false,
          xResearch: true,
          parkDirectMessages: true,
          cacheKeepWarm: true,
          autoStartVps: true,
          computer: "auto",
        }),
      ).toEqual({
        botId: "b1",
        title: "",
        description: "",
        soul: "",
        notifications: false,
        speakReplies: true,
        replyStyle: "default",
        voice: "",
        voiceNotes: true,
        voiceNoteEveryReply: null,
        memoryEnabled: true,
        memoryUpkeep: true,
        helperModel: true,
        browser: true,
        recordBrowserSteps: false,
        composio: true,
        xResearch: false,
        parkDirectMessages: false,
        cacheKeepWarm: null,
        autoStartVps: false,
        computer: "cloud",
      });

      await expect(entry.write({ botId: "b1", computer: "auto", title: "Chief" })).resolves.toBeNull();
      expect(h.patchBot).toHaveBeenCalledWith("b1", { title: "Chief", computer: null });

      h.setPatchResult("bot is busy");
      await expect(entry.write({ botId: "b1", computer: "browser" })).resolves.toBe("bot is busy");
      expect(h.patchBot).toHaveBeenLastCalledWith("b1", { computer: "browser" });
    });
  });
});
