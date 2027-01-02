import type { ConfigStatus } from "@/state/config-status";

// A section left out here is wiped from state.config whenever a config frame lands.
export type ConfigStatusFrame = Pick<
  ConfigStatus,
  "awakeLimit" | "pausedBots" | "pausedByPerson" | "heldBots" | "reliedOnEngines" | "xai" | "mistral" | "minimax" | "cerebras" | "groq" | "greenference" | "modelgo" | "meta" | "deepseek" | "xResearch" | "treg" | "postiz" | "anthropic" | "openai" | "openrouter" | "openaiCompat" | "fleet" | "composio" | "box" | "vps" | "rooms" | "mcp" | "threads" | "threadTitles" | "taskRoutingDefaults" | "automaticRecovery" | "cacheKeepWarm" | "teammateSkills" | "disabledEngines" | "disabledEnginesEnv" | "localVm" | "opencodeGo" | "tts" | "decider" | "helpers" | "imageGen" | "videoGen" | "live" | "savedKeys" | "profile" | "everyBotRules" | "language" | "features" | "onboarding" | "browserEngine" | "browserProfiles" | "edition" | "budgets" | "billing" | "managedPolicy" | "cloudHome" | "hostedWorkspace" | "mcpLink" | "team" | "workspaceBanner" | "toolGroups"
>;

/** `held`: the config the store holds now, which keeps `threadTitles` and `reliedOnEngines` when a frame leaves them out. */
export function configStatusFromFrame(frame: ConfigStatusFrame, held?: ConfigStatus | null): ConfigStatus {
  return {
    xai: frame.xai,
    mistral: frame.mistral, minimax: frame.minimax,
    cerebras: frame.cerebras,
    groq: frame.groq, greenference: frame.greenference, modelgo: frame.modelgo, deepseek: frame.deepseek,
    meta: frame.meta, xResearch: frame.xResearch, treg: frame.treg, postiz: frame.postiz,
    anthropic: frame.anthropic,
    openai: frame.openai,
    openrouter: frame.openrouter,
    openaiCompat: frame.openaiCompat,
    fleet: frame.fleet, toolGroups: frame.toolGroups,
    composio: frame.composio,
    box: frame.box,
    vps: frame.vps,
    rooms: frame.rooms,
    mcp: frame.mcp,
    threads: frame.threads,
    threadTitles: frame.threadTitles ?? held?.threadTitles,
    automaticRecovery: frame.automaticRecovery,
    taskRoutingDefaults: frame.taskRoutingDefaults,
    cacheKeepWarm: frame.cacheKeepWarm,
    teammateSkills: frame.teammateSkills,
    disabledEngines: frame.disabledEngines ?? held?.disabledEngines,
    disabledEnginesEnv: frame.disabledEnginesEnv ?? held?.disabledEnginesEnv,
    localVm: frame.localVm,
    opencodeGo: frame.opencodeGo,
    tts: frame.tts,
    decider: frame.decider, helpers: frame.helpers,
    imageGen: frame.imageGen,
    videoGen: frame.videoGen,
    live: frame.live, savedKeys: frame.savedKeys,
    profile: frame.profile, everyBotRules: frame.everyBotRules,
    language: frame.language,
    features: frame.features,
    onboarding: frame.onboarding,
    browserEngine: frame.browserEngine,
    browserProfiles: frame.browserProfiles,
    edition: frame.edition,
    budgets: frame.budgets,
    billing: frame.billing,
    managedPolicy: frame.managedPolicy,
    reliedOnEngines: frame.reliedOnEngines ?? held?.reliedOnEngines,
    ...(frame.pausedByPerson ? { pausedByPerson: frame.pausedByPerson } : {}), ...(frame.heldBots ? { heldBots: frame.heldBots } : {}),
    ...(frame.cloudHome ? { cloudHome: true } : {}), ...(frame.hostedWorkspace ? { hostedWorkspace: true } : {}), ...(frame.mcpLink ? { mcpLink: true as const } : {}), ...(frame.team ? { team: frame.team } : {}), ...(frame.awakeLimit !== undefined ? { awakeLimit: frame.awakeLimit } : {}), ...(frame.pausedBots ? { pausedBots: frame.pausedBots } : {}), ...(frame.workspaceBanner ? { workspaceBanner: frame.workspaceBanner } : {}),
  };
}
