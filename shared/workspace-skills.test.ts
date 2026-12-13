import { describe, expect, it } from "vitest";
import {
  ALL_BOTS_SCOPE,
  normalizeSkillScope,
  skillAppliesToBot,
  skillInScopeForBot,
  type SkillScope,
} from "./workspace-skills";

describe("ALL_BOTS_SCOPE", () => {
  it("targets all bots with empty departments and bots lists", () => {
    expect(ALL_BOTS_SCOPE).toEqual({
      allBots: true,
      departments: [],
      bots: [],
    });
  });
});

describe("normalizeSkillScope", () => {
  it("defaults to allBots when omitted or null", () => {
    expect(normalizeSkillScope()).toEqual(ALL_BOTS_SCOPE);
    expect(normalizeSkillScope(undefined)).toEqual(ALL_BOTS_SCOPE);
    expect(normalizeSkillScope(null)).toEqual(ALL_BOTS_SCOPE);
  });

  it("returns a fresh object copy rather than ALL_BOTS_SCOPE reference", () => {
    const normalized = normalizeSkillScope(null);
    expect(normalized).not.toBe(ALL_BOTS_SCOPE);
  });

  it("clears departments, bots, and omits devices when allBots is true", () => {
    const normalized = normalizeSkillScope({
      allBots: true,
      departments: ["Sales", "Ops"],
      bots: ["bot-1"],
      devices: ["local", "cloud:team-1"],
    });
    expect(normalized).toEqual({ allBots: true, departments: [], bots: [] });
    expect("devices" in normalized).toBe(false);
  });

  it("treats non-boolean true allBots as false", () => {
    const normalized = normalizeSkillScope({
      allBots: false,
      departments: [],
      bots: [],
    });
    expect(normalized).toEqual({ allBots: false, departments: [], bots: [] });
    expect(normalizeSkillScope({})).toEqual({ allBots: false, departments: [], bots: [] });
  });

  it("trims, deduplicates, drops blanks, and sorts departments, bots, and devices", () => {
    const normalized = normalizeSkillScope({
      allBots: false,
      departments: ["  Sales ", "Engineering", "", "   ", "Sales"],
      bots: [" bot-b", "bot-a ", "bot-b", ""],
      devices: [" vps:prod ", "local", "  ", "local", "cloud:t1"],
    });
    expect(normalized).toEqual({
      allBots: false,
      departments: ["Engineering", "Sales"],
      bots: ["bot-a", "bot-b"],
      devices: ["cloud:t1", "local", "vps:prod"],
    });
  });

  it("omits devices property when devices array normalizes to empty", () => {
    const normalized = normalizeSkillScope({
      allBots: false,
      departments: ["Finance"],
      bots: [],
      devices: ["", "   "],
    });
    expect(normalized).toEqual({
      allBots: false,
      departments: ["Finance"],
      bots: [],
    });
    expect("devices" in normalized).toBe(false);
  });
});

describe("skillInScopeForBot", () => {
  it("matches any bot when allBots is true", () => {
    expect(skillInScopeForBot(ALL_BOTS_SCOPE, { id: "bot-1" })).toBe(true);
    expect(skillInScopeForBot(ALL_BOTS_SCOPE, { id: "bot-2", section: null })).toBe(true);
  });

  it("matches by trimmed department matching bot.section", () => {
    const scope: SkillScope = { allBots: false, departments: ["Research"], bots: [] };
    expect(skillInScopeForBot(scope, { id: "bot-1", section: "Research" })).toBe(true);
    expect(skillInScopeForBot(scope, { id: "bot-1", section: " Research " })).toBe(true);
    expect(skillInScopeForBot(scope, { id: "bot-1", section: "Sales" })).toBe(false);
    expect(skillInScopeForBot(scope, { id: "bot-1", section: "   " })).toBe(false);
    expect(skillInScopeForBot(scope, { id: "bot-1", section: null })).toBe(false);
    expect(skillInScopeForBot(scope, { id: "bot-1" })).toBe(false);
  });

  it("matches by explicit bot ID", () => {
    const scope: SkillScope = { allBots: false, departments: [], bots: ["bot-alpha"] };
    expect(skillInScopeForBot(scope, { id: "bot-alpha" })).toBe(true);
    expect(skillInScopeForBot(scope, { id: "bot-beta", section: "Engineering" })).toBe(false);
  });

  it("matches when any bot device ID is included in scope.devices", () => {
    const scope: SkillScope = {
      allBots: false,
      departments: [],
      bots: [],
      devices: ["local", "cloud:team-9"],
    };
    expect(skillInScopeForBot(scope, { id: "bot-1" }, ["vps:eu", "cloud:team-9"])).toBe(true);
    expect(skillInScopeForBot(scope, { id: "bot-1" }, ["vps:eu"])).toBe(false);
    expect(skillInScopeForBot(scope, { id: "bot-1" }, [])).toBe(false);
    expect(skillInScopeForBot(scope, { id: "bot-1" })).toBe(false);
  });

  it("returns false when scope has empty targets", () => {
    const empty: SkillScope = { allBots: false, departments: [], bots: [] };
    expect(skillInScopeForBot(empty, { id: "bot-1", section: "Ops" }, ["local"])).toBe(false);
  });
});

describe("skillAppliesToBot", () => {
  it("applies when in scope and not in botOff", () => {
    expect(skillAppliesToBot(ALL_BOTS_SCOPE, { id: "bot-1" })).toBe(true);
    expect(skillAppliesToBot(ALL_BOTS_SCOPE, { id: "bot-1" }, ["bot-2"])).toBe(true);
  });

  it("excludes bot when its ID is in botOff even if allBots, department, bot, or device matches", () => {
    expect(skillAppliesToBot(ALL_BOTS_SCOPE, { id: "bot-1" }, ["bot-1"])).toBe(false);

    const specificScope: SkillScope = {
      allBots: false,
      departments: ["Engineering"],
      bots: ["bot-1"],
      devices: ["local"],
    };
    expect(
      skillAppliesToBot(specificScope, { id: "bot-1", section: "Engineering" }, ["bot-1"], ["local"]),
    ).toBe(false);
  });

  it("respects device matching when not opted out", () => {
    const deviceScope: SkillScope = {
      allBots: false,
      departments: [],
      bots: [],
      devices: ["vps:edge"],
    };
    expect(skillAppliesToBot(deviceScope, { id: "bot-1" }, [], ["vps:edge"])).toBe(true);
    expect(skillAppliesToBot(deviceScope, { id: "bot-1" }, [], ["local"])).toBe(false);
  });
});
