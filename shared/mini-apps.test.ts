import { describe, expect, it } from "vitest";
import {
  DEFAULT_MINI_APP_KINDS,
  MINI_APP_ACTION_CAPABILITY_BASE,
  MINI_APP_AGENT_TEAM_BASE_RESOURCES,
  MINI_APP_DASHBOARD_RESOURCES,
  MINI_APP_ICON_PRESETS,
  MINI_APP_RELEASE_ASSETS,
  MINI_APP_RELEASE_BOUNDS,
  MINI_APP_RELEASE_REPO,
  MINI_APP_SHIPPED_TEMPLATE_KINDS,
} from "./mini-apps.ts";

describe("shared/mini-apps runtime constants and contracts", () => {
  it("exposes expected dashboard resources with agent-team base subset", () => {
    expect(MINI_APP_DASHBOARD_RESOURCES).toEqual({
      "agent-team": ["teams", "activity", "configuration", "team-rules", "skill"],
      usage: ["usage"],
    });
    expect(MINI_APP_AGENT_TEAM_BASE_RESOURCES).toEqual(["teams", "activity"]);
    for (const resource of MINI_APP_AGENT_TEAM_BASE_RESOURCES) {
      expect(MINI_APP_DASHBOARD_RESOURCES["agent-team"]).toContain(resource);
    }
  });

  it("includes every shipped template and dashboard kind in DEFAULT_MINI_APP_KINDS without duplicates", () => {
    expect(MINI_APP_SHIPPED_TEMPLATE_KINDS).toEqual([
      "bookkeeping",
      "x_ai_digest",
      "github_activity",
      "mojo",
    ]);
    expect(DEFAULT_MINI_APP_KINDS).toEqual([
      "bookkeeping",
      "x_ai_digest",
      "github_activity",
      "agent-team",
      "usage",
      "hongguo",
      "mojo",
    ]);
    expect(new Set(DEFAULT_MINI_APP_KINDS).size).toBe(DEFAULT_MINI_APP_KINDS.length);
    for (const kind of MINI_APP_SHIPPED_TEMPLATE_KINDS) {
      expect(DEFAULT_MINI_APP_KINDS).toContain(kind);
    }
    for (const dashboardKind of Object.keys(MINI_APP_DASHBOARD_RESOURCES)) {
      expect(DEFAULT_MINI_APP_KINDS).toContain(dashboardKind);
    }
  });

  it("defines unique non-empty icon presets and base action capabilities", () => {
    expect(MINI_APP_ICON_PRESETS.length).toBeGreaterThan(0);
    expect(new Set(MINI_APP_ICON_PRESETS).size).toBe(MINI_APP_ICON_PRESETS.length);
    for (const preset of MINI_APP_ICON_PRESETS) {
      expect(preset).toMatch(/^[a-z][a-z0-9-]*$/);
    }

    expect(MINI_APP_ACTION_CAPABILITY_BASE).toEqual([
      "action:routine-run",
      "action:bot-task",
      "action:dataset-append",
      "action:dataset-write",
    ]);
    expect(new Set(MINI_APP_ACTION_CAPABILITY_BASE).size).toBe(MINI_APP_ACTION_CAPABILITY_BASE.length);
  });

  it("pins release repository, release assets, and positive byte bounds", () => {
    expect(MINI_APP_RELEASE_REPO).toBe("MashellHan/mymausbotminiapps");
    expect(MINI_APP_RELEASE_ASSETS).toEqual(["manifest.json", "index.html", "queries.json"]);
    expect(MINI_APP_RELEASE_BOUNDS).toEqual({
      manifestBytes: 16 * 1024,
      htmlBytes: 512 * 1024,
      queriesBytes: 64 * 1024,
    });
    expect(MINI_APP_RELEASE_BOUNDS.manifestBytes).toBeLessThan(MINI_APP_RELEASE_BOUNDS.queriesBytes);
    expect(MINI_APP_RELEASE_BOUNDS.queriesBytes).toBeLessThan(MINI_APP_RELEASE_BOUNDS.htmlBytes);
  });
});
