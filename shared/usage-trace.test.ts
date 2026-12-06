import { describe, expect, it } from "vitest";
import { traceRootId, traceToolLook } from "./usage-trace.ts";

describe("traceRootId", () => {
  it("joins thread and turn ids with a tilde", () => {
    expect(traceRootId("thread-1", "turn-2")).toBe("thread-1~turn-2");
    expect(traceRootId("", "")).toBe("~");
  });

  it("percent-encodes reserved delimiters in thread and turn ids", () => {
    expect(traceRootId("room/a?b=1", "turn:2 #3")).toBe("room%2Fa%3Fb%3D1~turn%3A2%20%233");
    expect(traceRootId("a~b", "c%d")).toBe("a~b~c%25d");
  });
});

describe("traceToolLook", () => {
  it("detects connected app actions and extracts the toolkit slug", () => {
    expect(traceToolLook("GITHUB_CREATE_ISSUE")).toEqual({ icon: "app", app: "github" });
    expect(traceToolLook("mcp__composio__SLACK_POST_MESSAGE")).toEqual({ icon: "app", app: "slack" });
    expect(traceToolLook("mcp__own_apps__LINEAR_CREATE_ISSUE")).toEqual({ icon: "app", app: "linear" });
    expect(traceToolLook("composio__NOTION_SEARCH")).toEqual({ icon: "app", app: "notion" });
    expect(traceToolLook("A1_DO_THING")).toEqual({ icon: "app", app: "a1" });
  });

  it("returns app without a toolkit slug for COMPOSIO meta actions and non-action connected-app tools", () => {
    expect(traceToolLook("COMPOSIO_SEARCH_TOOLS")).toEqual({ icon: "app" });
    expect(traceToolLook("mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL")).toEqual({ icon: "app" });
    expect(traceToolLook("mcp__composio__list_toolkits")).toEqual({ icon: "app" });
    expect(traceToolLook("mcp__own_apps__connect_account")).toEqual({ icon: "app" });
  });

  it("detects browser and computer surface tools before built-in name fallbacks", () => {
    expect(traceToolLook("mcp__browser__navigate")).toEqual({ icon: "browser" });
    expect(traceToolLook("browser__snapshot")).toEqual({ icon: "browser" });
    expect(traceToolLook("agent_browser_open")).toEqual({ icon: "browser" });
    expect(traceToolLook("browser_navigate")).toEqual({ icon: "browser" });

    expect(traceToolLook("mcp__computer__click")).toEqual({ icon: "computer" });
    expect(traceToolLook("computer__screenshot")).toEqual({ icon: "computer" });
    expect(traceToolLook("computer_click")).toEqual({ icon: "computer" });
    expect(traceToolLook("computer_exec")).toEqual({ icon: "computer" });
    expect(traceToolLook("browser_click")).toEqual({ icon: "computer" });
    expect(traceToolLook("browser_fill")).toEqual({ icon: "computer" });
    expect(traceToolLook("open_url")).toEqual({ icon: "computer" });
    expect(traceToolLook("screenshot")).toEqual({ icon: "computer" });
  });

  it("maps built-in tool names across all categories and strips namespaces case-insensitively", () => {
    const cases: Array<[string, string]> = [
      ["web_search", "search"],
      ["mcp__agents__websearch", "search"],
      ["Web_Fetch", "web"],
      ["fetch_url", "web"],
      ["bash", "terminal"],
      ["vm_exec", "terminal"],
      ["run_shell_command", "terminal"],
      ["Read_File", "files"],
      ["apply_patch", "files"],
      ["mcp__agents__attach_file", "files"],
      ["memory_update", "memory"],
      ["session_search", "memory"],
      ["routine", "routine"],
      ["cron_daily", "routine"],
      ["delete_trigger", "routine"],
      ["publish_page", "page"],
      ["pages_list", "page"],
      ["show_widget", "widget"],
      ["status_card", "widget"],
      ["coordinate_bots", "bots"],
      ["start_thread", "bots"],
      ["post_to_room", "bots"],
      ["phone_tap", "phone"],
      ["adb_devices", "phone"],
      ["update_plan", "plan"],
      ["think", "plan"],
      ["generate_image", "image"],
      ["edit_image", "image"],
    ];

    for (const [name, icon] of cases) {
      expect(traceToolLook(name), name).toEqual({ icon });
    }
  });

  it("maps own server icons, external MCP servers, and fallback tool icons", () => {
    expect(traceToolLook("mcp__phone__unknown_action")).toEqual({ icon: "phone" });
    expect(traceToolLook("mcp__data__query_sql")).toEqual({ icon: "data" });
    expect(traceToolLook("mcp__dweb__browse")).toEqual({ icon: "web" });

    expect(traceToolLook("mcp__github__list_prs")).toEqual({ icon: "mcp", server: "github" });
    expect(traceToolLook("mcp__notion__get_page")).toEqual({ icon: "mcp", server: "notion" });
    expect(traceToolLook("mcp__custom__web_search")).toEqual({ icon: "search" });

    expect(traceToolLook("mcp__agents__custom_helper")).toEqual({ icon: "tool" });
    expect(traceToolLook("mcp__ogb__custom_helper")).toEqual({ icon: "tool" });
    expect(traceToolLook("agents__custom_helper")).toEqual({ icon: "tool" });
    expect(traceToolLook("A_SHORT_PREFIX")).toEqual({ icon: "tool" });
    expect(traceToolLook("mcp__")).toEqual({ icon: "tool" });
    expect(traceToolLook("")).toEqual({ icon: "tool" });
  });
});
