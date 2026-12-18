import { describe, expect, it } from "vitest";
import { WATCHER_OPTIONS_CARD_BOT_ID } from "../../shared/options-card.ts";
import { READ_ONLY_ANNOTATIONS, READ_ONLY_AGENT_TOOL_NAMES } from "../agent-tool-policy.ts";
import {
  availableTools,
  catalogProfileFromEnv,
  fullInputSchema,
  SHARED_COMPUTER_TOOL_NAMES,
  WEEKDAYS,
  type CatalogProfile,
} from "./agents-catalog.ts";

const BASE_PROFILE: CatalogProfile = {
  skillAuthoring: false,
  sharedComputers: false,
  voiceNotes: false,
  cloudHome: false,
  chief: false,
  botId: "bot-regular",
};

const FULL_PROFILE: CatalogProfile = {
  skillAuthoring: true,
  sharedComputers: true,
  voiceNotes: true,
  xResearch: true,
  research: true,
  cloudHome: false,
  memoryEnabled: true,
  chief: true,
  botId: WATCHER_OPTIONS_CARD_BOT_ID,
  team: false,
  mausbot: true,
  computerSelection: true,
  localVm: true,
  room: false,
  imageGeneration: true,
  meetings: true,
  appHosting: true,
  toolsOff: [],
};

const toolNames = (profile: CatalogProfile) => availableTools(profile).map((tool) => tool.name);
const findTool = (profile: CatalogProfile, name: string) => availableTools(profile).find((tool) => tool.name === name);
type SchemaProperty = {
  enum?: string[];
  description?: string;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  maxLength?: number;
} & Record<string, unknown>;
const schemaProperties = (schema: unknown): Record<string, SchemaProperty> =>
  (schema as { properties?: Record<string, SchemaProperty> } | undefined)?.properties ?? {};

describe("agents-catalog", () => {
  it("exports canonical weekdays and shared computer tool names", () => {
    expect(WEEKDAYS).toEqual([
      "monday",
      "tuesday",
      "wednesday",
      "thursday",
      "friday",
      "saturday",
      "sunday",
    ]);
    expect([...SHARED_COMPUTER_TOOL_NAMES]).toEqual(["list_shared_computers", "shared_computer"]);
  });

  it("parses CatalogProfile from environment variables with safe defaults", () => {
    expect(catalogProfileFromEnv({})).toEqual({
      skillAuthoring: false,
      sharedComputers: false,
      voiceNotes: false,
      speech: false,
      xResearch: false,
      research: false,
      cloudHome: false,
      memoryEnabled: true,
      chief: false,
      teammateSkills: true,
      botId: "",
      team: false,
      mausbot: false,
      computerSelection: false,
      localVm: true,
      room: false,
      imageGeneration: false,
      videoGeneration: false,
      meetings: false,
      appHosting: false,
      toolsOff: [],
    });

    expect(
      catalogProfileFromEnv({
        OMB_SKILL_AUTHORING_ENABLED: "1",
        OMB_SHARED_COMPUTERS_ENABLED: "true",
        OMB_VOICE_NOTES: "1",
        OMB_SPEECH: "1",
        OMB_X_RESEARCH: "1",
        OMB_RESEARCH: "0",
        OMB_CLOUD_HOME: "1",
        OMB_MEMORY_ENABLED: "0",
        OMB_CHIEF_OF_STAFF: "1",
        OMB_TEAMMATE_SKILLS: "0",
        OMB_BOT_ID: "bot-alpha",
        OMB_TEAM_PEOPLE: "1",
        OMB_MAUSBOT: "1",
        OMB_COMPUTER_SELECTION: "1",
        OMB_LOCAL_VM: "0",
        OMB_ROOM: "1",
        OMB_IMAGE_GENERATION: "1",
        OMB_VIDEO_GENERATION: "1",
        OMB_MEETINGS: "1",
        OMB_APP_HOSTING: "1",
        OMB_TOOLS_OFF: "email,unknown,pages,pages",
      }),
    ).toEqual({
      skillAuthoring: true,
      sharedComputers: false,
      voiceNotes: true,
      speech: true,
      xResearch: true,
      research: false,
      cloudHome: true,
      memoryEnabled: false,
      chief: true,
      teammateSkills: false,
      botId: "bot-alpha",
      team: true,
      mausbot: true,
      computerSelection: true,
      localVm: false,
      room: true,
      imageGeneration: true,
      videoGeneration: true,
      meetings: true,
      appHosting: true,
      toolsOff: ["pages", "email"],
    });
  });

  it("produces unique tool names and preserves read-only annotations without mutating subsequent calls", () => {
    const fullTools = availableTools(FULL_PROFILE);
    const names = fullTools.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);

    for (const tool of fullTools) {
      if (READ_ONLY_AGENT_TOOL_NAMES.has(tool.name)) {
        expect("annotations" in tool ? tool.annotations : undefined, tool.name).toEqual(READ_ONLY_ANNOTATIONS);
      } else {
        expect("annotations" in tool ? tool.annotations : undefined, tool.name).toBeUndefined();
      }
    }

    const restrictedNames = toolNames(BASE_PROFILE);
    expect(restrictedNames).not.toContain("create_bot");
    expect(restrictedNames).not.toContain("list_unread_notifications");

    // Re-running with FULL_PROFILE must still return the complete unmutated tool set and schemas.
    const secondFull = availableTools(FULL_PROFILE);
    expect(secondFull).toEqual(fullTools);
  });

  it("gates create_options_card strictly to the Watcher bot id", () => {
    expect(toolNames(BASE_PROFILE)).not.toContain("create_options_card");
    expect(toolNames({ ...BASE_PROFILE, botId: WATCHER_OPTIONS_CARD_BOT_ID })).toContain("create_options_card");
  });

  it("gates memory, computerSelection, voiceNotes, skills, images, appHosting, meetings, and mausbot tools", () => {
    const base = toolNames(BASE_PROFILE);
    expect(base).toContain("memory_update");
    expect(base).toContain("memory_log");
    expect(base).not.toContain("select_computer");
    expect(base).not.toContain("send_voice_note");
    expect(base).not.toContain("skills_list");
    expect(base).not.toContain("skill_manage");
    expect(base).not.toContain("generate_image");
    expect(base).not.toContain("edit_image");
    expect(base).not.toContain("publish_app");
    expect(base).not.toContain("check_app_hosting");
    expect(base).not.toContain("join_meeting");
    expect(base).not.toContain("reset_cloud_computer");
    expect(base).not.toContain("list_unread_notifications");
    expect(base).not.toContain("mark_notifications_read");

    const noMemory = toolNames({ ...BASE_PROFILE, memoryEnabled: false });
    expect(noMemory).not.toContain("memory_update");
    expect(noMemory).not.toContain("memory_log");

    const enabled = toolNames({
      ...BASE_PROFILE,
      computerSelection: true,
      voiceNotes: true,
      skillAuthoring: true,
      imageGeneration: true,
      appHosting: true,
      meetings: true,
      mausbot: true,
    });
    expect(enabled).toEqual(
      expect.arrayContaining([
        "select_computer",
        "send_voice_note",
        "skills_list",
        "skill_manage",
        "generate_image",
        "edit_image",
        "publish_app",
        "check_app_hosting",
        "join_meeting",
        "meeting_status",
        "post_in_meeting_chat",
        "leave_meeting",
        "post_meeting_notes",
        "reset_cloud_computer",
        "list_unread_notifications",
        "mark_notifications_read",
      ]),
    );
  });

  it("gates shared computer tools and ask_for_computer based on sharedComputers, cloudHome, and team flags", () => {
    expect(toolNames(BASE_PROFILE)).not.toContain("list_shared_computers");
    expect(toolNames(BASE_PROFILE)).not.toContain("shared_computer");
    expect(toolNames(BASE_PROFILE)).not.toContain("ask_for_computer");

    const localShared = toolNames({ ...BASE_PROFILE, sharedComputers: true, cloudHome: false });
    expect(localShared).toContain("list_shared_computers");
    expect(localShared).toContain("shared_computer");
    expect(localShared).not.toContain("ask_for_computer");

    const cloudHomeShared = toolNames({ ...BASE_PROFILE, sharedComputers: true, cloudHome: true });
    expect(cloudHomeShared).toContain("list_shared_computers");
    expect(cloudHomeShared).toContain("shared_computer");
    expect(cloudHomeShared).toContain("ask_for_computer");

    const teamCloudShared = toolNames({ ...BASE_PROFILE, sharedComputers: true, cloudHome: true, team: true });
    expect(teamCloudShared).toContain("list_shared_computers");
    expect(teamCloudShared).toContain("shared_computer");
    expect(teamCloudShared).not.toContain("ask_for_computer");
  });

  it("gates X and research tools independently", () => {
    expect(toolNames({ ...BASE_PROFILE, xResearch: false, research: true })).not.toContain("x_search");
    expect(toolNames({ ...BASE_PROFILE, xResearch: false, research: true })).not.toContain("research_search");

    const xOnly = toolNames({ ...BASE_PROFILE, xResearch: true, research: false });
    expect(xOnly).toContain("x_search");
    expect(xOnly).not.toContain("research_search");
    expect(xOnly).not.toContain("research_endpoint");
    expect(xOnly).not.toContain("research_call");

    const both = toolNames({ ...BASE_PROFILE, xResearch: true, research: true });
    expect(both).toEqual(expect.arrayContaining(["x_search", "research_search", "research_endpoint", "research_call"]));
  });

  it("removes wait, check_back, swarm, withdraw_waiting_thread, and chat_folders in rooms while keeping rename_thread", () => {
    const direct = toolNames(BASE_PROFILE);
    const room = toolNames({ ...BASE_PROFILE, room: true });
    const removed = [
      "wait_until",
      "list_waits",
      "cancel_wait",
      "check_back",
      "withdraw_waiting_thread",
      "swarm",
      "chat_folders",
    ];
    expect(direct).toEqual(expect.arrayContaining(removed));
    for (const name of removed) expect(room).not.toContain(name);
    expect(room).toContain("rename_thread");
  });

  it("hides Chief-only tools and strips Chief target parameters/descriptions for non-Chief bots", () => {
    const nonChiefNames = toolNames({ ...BASE_PROFILE, meetings: true, skillAuthoring: true, chief: false });
    for (const chiefOnly of [
      "create_bot",
      "list_team_setup",
      "list_team_library",
      "propose_team_setup",
      "propose_bot_deletion",
      "manage_room",
      "retry_thread",
    ]) {
      expect(nonChiefNames).not.toContain(chiefOnly);
    }

    const chiefSkill = findTool({ ...BASE_PROFILE, skillAuthoring: true, chief: true }, "skill_manage")!;
    const nonChiefSkill = findTool({ ...BASE_PROFILE, skillAuthoring: true, chief: false }, "skill_manage")!;
    expect(chiefSkill.description).toContain("action teammates");
    expect(nonChiefSkill.description).not.toContain("action teammates");
    expect((chiefSkill.inputSchema as { properties: Record<string, { enum?: string[] }> }).properties.action?.enum).toContain("teammates");
    expect((nonChiefSkill.inputSchema as { properties: Record<string, { enum?: string[] }> }).properties.action?.enum).not.toContain("teammates");
    expect((chiefSkill.inputSchema as { properties: Record<string, unknown> }).properties).toHaveProperty("changes");
    expect((nonChiefSkill.inputSchema as { properties: Record<string, unknown> }).properties).not.toHaveProperty("changes");

    for (const toolName of ["propose_profile", "propose_model", "reset_cloud_computer"] as const) {
      const chiefTool = findTool({ ...BASE_PROFILE, meetings: true, chief: true }, toolName)!;
      const nonChiefTool = findTool({ ...BASE_PROFILE, meetings: true, chief: false }, toolName)!;
      if (toolName === "propose_model") {
        expect(chiefTool.description).toContain("for a Chief the ids");
      } else {
        expect(chiefTool.description).toContain("for_bot_id");
      }
      expect(nonChiefTool.description).not.toContain("for_bot_id");
      expect((chiefTool.inputSchema as { properties: Record<string, unknown> }).properties).toHaveProperty("for_bot_id");
      expect((nonChiefTool.inputSchema as { properties: Record<string, unknown> }).properties).not.toHaveProperty("for_bot_id");
    }

    const chiefProfileProps = (findTool({ ...BASE_PROFILE, chief: true }, "propose_profile")!.inputSchema as { properties: Record<string, unknown> }).properties;
    const nonChiefProfileProps = (findTool({ ...BASE_PROFILE, chief: false }, "propose_profile")!.inputSchema as { properties: Record<string, unknown> }).properties;
    expect(chiefProfileProps).toHaveProperty("browserProfile");
    expect(nonChiefProfileProps).not.toHaveProperty("browserProfile");
  });

  it("adapts select_computer surfaces and local-only tools across cloudHome, localVm=false, and desktop defaults", () => {
    const defaultSelect = findTool({ ...BASE_PROFILE, computerSelection: true, cloudHome: false, localVm: true }, "select_computer")!;
    expect(schemaProperties(defaultSelect.inputSchema).surface?.enum).toEqual([
      "auto",
      "cloud",
      "vm",
      "local",
      "browser",
    ]);
    expect(toolNames(BASE_PROFILE)).toEqual(expect.arrayContaining(["vm_exec", "mini_app_info", "mini_app_report"]));

    const noLocalVmNames = toolNames({ ...BASE_PROFILE, computerSelection: true, cloudHome: false, localVm: false });
    expect(noLocalVmNames).not.toContain("vm_exec");
    expect(noLocalVmNames).toContain("mini_app_info");
    const noLocalVmSelect = findTool({ ...BASE_PROFILE, computerSelection: true, cloudHome: false, localVm: false }, "select_computer")!;
    expect(schemaProperties(noLocalVmSelect.inputSchema).surface?.enum).toEqual([
      "auto",
      "cloud",
      "local",
      "browser",
    ]);
    expect(schemaProperties(noLocalVmSelect.inputSchema).surface?.description).toContain("cannot give a bot a Local VM");

    // cloudHome takes precedence over localVm=false and hides all local-only tools including Mini Apps.
    const cloudHomeNames = toolNames({ ...BASE_PROFILE, computerSelection: true, cloudHome: true, localVm: false });
    expect(cloudHomeNames).not.toContain("vm_exec");
    expect(cloudHomeNames).not.toContain("mini_app_info");
    expect(cloudHomeNames).not.toContain("mini_app_report");
    const cloudHomeSelect = findTool({ ...BASE_PROFILE, computerSelection: true, cloudHome: true, localVm: false }, "select_computer")!;
    expect(schemaProperties(cloudHomeSelect.inputSchema).surface?.enum).toEqual([
      "auto",
      "cloud",
      "browser",
    ]);
    expect(schemaProperties(cloudHomeSelect.inputSchema).surface?.description).toContain("runs in the cloud");
  });

  it("filters out disabled tool groups via toolsOff without dropping unrelated tools", () => {
    const withMeetings = toolNames({ ...BASE_PROFILE, meetings: true, imageGeneration: true });
    expect(withMeetings).toContain("join_meeting");
    expect(withMeetings).toContain("generate_image");

    const filtered = toolNames({ ...BASE_PROFILE, meetings: true, imageGeneration: true, toolsOff: ["meetings", "images"] });
    expect(filtered).not.toContain("join_meeting");
    expect(filtered).not.toContain("post_meeting_notes");
    expect(filtered).not.toContain("generate_image");
    expect(filtered).not.toContain("edit_image");
    expect(filtered).toContain("reset_cloud_computer");
    expect(filtered).toContain("show_widget");
  });

  it("exposes uncompacted schemas via fullInputSchema and returns undefined for unknown tool names", () => {
    expect(fullInputSchema("non_existent_tool")).toBeUndefined();

    const fullCoordinateProps = schemaProperties(fullInputSchema("coordinate_bots"));
    expect(fullCoordinateProps.bot_ids).toMatchObject({ minItems: 1, maxItems: 4, uniqueItems: true });
    expect(fullCoordinateProps.message?.maxLength).toBe(12_000);

    const listedCoordinateProps = schemaProperties(findTool(BASE_PROFILE, "coordinate_bots")!.inputSchema);
    expect(listedCoordinateProps.bot_ids).not.toHaveProperty("maxItems");
    expect(listedCoordinateProps.message).not.toHaveProperty("maxLength");

    expect(fullInputSchema("list_unread_notifications")).toEqual({
      type: "object",
      additionalProperties: false,
      properties: {},
    });
  });
});
