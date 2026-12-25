import { readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_DEEPSEEK_VOICE } from "../../shared/deepseek-voice.ts";
import { CLOUD_WELCOME_DONE } from "../../shared/cloud-hints.ts";
import type { BrowserCleanupRequest } from "../browser-lifecycle-cleanup.ts";
import { DATA_DIR, type AppConfig } from "../config.ts";
import type { InstanceConfigMap, ModelSelection, ProviderInstance } from "../contracts.ts";
import { HOSTED_PROVIDER_SETTINGS_ERROR } from "../hosted-models.ts";
import type { RequestAuth } from "../request-auth.ts";
import { SIGN_IN_ENV } from "../sign-in-env.ts";
import type { BotRecord } from "../store.ts";
import {
  createConfigRoutes,
  type ConfigRouteDeps,
  type ConfigStatus,
  type RemoteComputerProvider,
} from "./config.ts";
import { PASS } from "./table.ts";

const DEFAULT_AUTH: RequestAuth = { kind: "loopback", scopes: ["admin"] };
const VALID_SKILL_MD = "---\nname: triage\ndescription: Triages incoming issues.\n---\n\n# Triage\n";
const MODEL_SELECTION: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };

function makeProvider(overrides: Partial<ProviderInstance> = {}): ProviderInstance {
  return {
    instanceId: "claude",
    driverKind: "claudeAgent",
    enabled: true,
    generateText: vi.fn(async () => "title"),
    models: {
      default: "claude-sonnet-5",
      options: [
        { id: "claude-sonnet-5", label: "Claude Sonnet 5" },
        { id: "claude-blocked", label: "Blocked", orgBlocked: true },
        { id: "claude-old", label: "Needs Update", needsCliUpdate: "2.2.0" },
      ],
    },
    ...overrides,
  } as unknown as ProviderInstance;
}

function makeBot(overrides: Partial<BotRecord> = {}): BotRecord {
  return {
    id: "bot-1",
    name: "Maus",
    busy: false,
    ...overrides,
  } as unknown as BotRecord;
}

interface HarnessOptions {
  cfg?: AppConfig;
  bots?: BotRecord[];
  auth?: RequestAuth;
  deps?: Partial<ConfigRouteDeps>;
  providerConfigs?: () => InstanceConfigMap;
}

function makeHarness(options: HarnessOptions = {}) {
  const cfg: AppConfig = options.cfg ?? {};
  const bots = options.bots ?? [];
  let providerBusy = false;
  let localVmModeBusy = false;
  const transitioning = new Set<RemoteComputerProvider>();
  const usedBrowserSessions = new Map<string, { command: string; env: Record<string, string> }>();
  const idleTimer = { setIdleMs: vi.fn<(ms: number) => void>() };
  const localVmModeDone = vi.fn<() => void>();

  const mocks = {
    patchBot: vi.fn<ConfigRouteDeps["store"]["patchBot"]>(() => null),
    clearVoiceSelections: vi.fn<ConfigRouteDeps["store"]["clearVoiceSelections"]>(),
    registryGet: vi.fn<ConfigRouteDeps["registry"]["get"]>(() => makeProvider()),
    forgetSnapshots: vi.fn<ConfigRouteDeps["registry"]["forgetSnapshots"]>(),
    revalidateEmailSessions: vi.fn<ConfigRouteDeps["sessions"]["revalidateEmailSessions"]>(),
    hasPendingProfile: vi.fn<ConfigRouteDeps["browserCleanup"]["hasPendingProfile"]>(() => false),
    prepareCleanup: vi.fn<ConfigRouteDeps["browserCleanup"]["prepare"]>((_kind, id, partitionId) => ({
      requestId: "11111111-1111-4111-8111-111111111111",
      kind: "profile",
      id,
      partitionId: partitionId ?? id,
      phase: "prepared",
    }) as BrowserCleanupRequest),
    abortCleanup: vi.fn<ConfigRouteDeps["browserCleanup"]["abort"]>(),
    commitCleanup: vi.fn<ConfigRouteDeps["browserCleanup"]["commit"]>((request) => ({ ...request, phase: "committed" })),
    ensureCleanup: vi.fn<ConfigRouteDeps["browserCleanup"]["ensure"]>(async () => true),
    browserCloseAll: vi.fn<ConfigRouteDeps["browserLive"]["closeAll"]>(),
    browserCloseForSession: vi.fn<ConfigRouteDeps["browserLive"]["closeForSession"]>(),
    browserHeldBy: vi.fn<ConfigRouteDeps["browserRuntime"]["heldBy"]>(() => null),
    closeBrowser: vi.fn<ConfigRouteDeps["closeBrowser"]>(async () => true),
    browserEngineSwitched: vi.fn<ConfigRouteDeps["browserEngineSwitched"]>(),
    deciderTestKey: vi.fn<ConfigRouteDeps["decider"]["testKey"]>(async () => ({
      ok: true,
      provider: "jev",
      answers: { type: "yesno", p: 1 },
      latencyMs: 1,
    })),
    sharedComputersClose: vi.fn<ConfigRouteDeps["sharedComputers"]["close"]>(),
    sharedComputerControlClose: vi.fn<ConfigRouteDeps["sharedComputerControl"]["close"]>(),
    sharedMembership: vi.fn<ConfigRouteDeps["sharedMembership"]>(() => false),
    lendingEnabled: vi.fn<ConfigRouteDeps["lendingEnabled"]>(() => true),
    providerConfigs: vi.fn<ConfigRouteDeps["providerConfigs"]>(options.providerConfigs ?? (() => ({}))),
    localVmIdleMs: vi.fn<ConfigRouteDeps["localVmIdleMs"]>(() => 600_000),
    localVmModeChanging: vi.fn<ConfigRouteDeps["localVmModeChanging"]>(() => localVmModeDone),
    localVmModeDone,
    managedBoatOwners: vi.fn<ConfigRouteDeps["managedBoatOwners"]>(() => []),
    providerOperationConflict: vi.fn<ConfigRouteDeps["providerOperationConflict"]>(() => null),
    perBotLocalVmCountForModeChange: vi.fn<ConfigRouteDeps["perBotLocalVmCountForModeChange"]>(async () => 0),
    checkedModelSelection: vi.fn<ConfigRouteDeps["checkedModelSelection"]>((raw) => ({
      ok: true,
      selection: raw as ModelSelection,
    })),
    policyModelRefusal: vi.fn<ConfigRouteDeps["policyModelRefusal"]>(() => undefined),
    browserSessionSpec: vi.fn<ConfigRouteDeps["browserSessionSpec"]>(() => ({ command: "browser", env: {} })),
    configStatus: vi.fn<ConfigRouteDeps["configStatus"]>(() => ({ ok: true, language: cfg.language ?? "en" })),
    configForAccess: vi.fn<ConfigRouteDeps["configForAccess"]>((status) => status),
    resyncOpenCodeProviderKeys: vi.fn<ConfigRouteDeps["resyncOpenCodeProviderKeys"]>(),
    revokeEngineCapabilities: vi.fn<ConfigRouteDeps["revokeEngineCapabilities"]>(),
    reloadProviders: vi.fn<ConfigRouteDeps["reloadProviders"]>(async () => {}),
    broadcast: vi.fn<ConfigRouteDeps["broadcast"]>(),
    drainQueuedSends: vi.fn<ConfigRouteDeps["drainQueuedSends"]>(),
  };

  const deps: ConfigRouteDeps = {
    store: {
      bots,
      patchBot: mocks.patchBot,
      clearVoiceSelections: mocks.clearVoiceSelections,
    },
    cfg,
    registry: {
      get: mocks.registryGet,
      forgetSnapshots: mocks.forgetSnapshots,
    },
    sessions: {
      revalidateEmailSessions: mocks.revalidateEmailSessions,
    },
    browserCleanup: {
      hasPendingProfile: mocks.hasPendingProfile,
      prepare: mocks.prepareCleanup,
      abort: mocks.abortCleanup,
      commit: mocks.commitCleanup,
      ensure: mocks.ensureCleanup,
    },
    browserLive: {
      closeAll: mocks.browserCloseAll,
      closeForSession: mocks.browserCloseForSession,
    },
    browserRuntime: {
      heldBy: mocks.browserHeldBy,
    },
    usedBrowserSessions,
    closeBrowser: mocks.closeBrowser,
    browserEngineSwitched: mocks.browserEngineSwitched,
    decider: {
      testKey: mocks.deciderTestKey,
    },
    sharedComputers: {
      close: mocks.sharedComputersClose,
    },
    sharedComputerControl: {
      close: mocks.sharedComputerControlClose,
    },
    hostedModels: false,
    cloudHome: false,
    sharedMembership: mocks.sharedMembership,
    lendingEnabled: mocks.lendingEnabled,
    providerConfigs: mocks.providerConfigs,
    localVmIdleMs: mocks.localVmIdleMs,
    localVmIdles: { values: () => [idleTimer] },
    localVmActiveThreads: { size: 0 },
    localVmLifecycleBusy: { size: 0 },
    localVmImageBusy: { get: () => false },
    localVmModeChangeBusy: { set: (busy) => { localVmModeBusy = busy; } },
    localVmModeChanging: mocks.localVmModeChanging,
    providerConfigBusy: {
      get: () => providerBusy,
      set: (busy) => { providerBusy = busy; },
    },
    computerProviderConfigTransitions: transitioning,
    managedBoatOwners: mocks.managedBoatOwners,
    providerOperationConflict: mocks.providerOperationConflict,
    perBotLocalVmCountForModeChange: mocks.perBotLocalVmCountForModeChange,
    checkedModelSelection: mocks.checkedModelSelection,
    policyModelRefusal: mocks.policyModelRefusal,
    browserSessionSpec: mocks.browserSessionSpec,
    configStatus: mocks.configStatus,
    configForAccess: mocks.configForAccess,
    resyncOpenCodeProviderKeys: mocks.resyncOpenCodeProviderKeys,
    revokeEngineCapabilities: mocks.revokeEngineCapabilities,
    reloadProviders: mocks.reloadProviders,
    broadcast: mocks.broadcast,
    drainQueuedSends: mocks.drainQueuedSends,
    ...options.deps,
  };

  const handler = createConfigRoutes(deps);

  async function call(
    method: string,
    pathWithQuery: string,
    body: unknown = {},
    auth: RequestAuth = options.auth ?? DEFAULT_AUTH,
    headers: Record<string, string> = {},
  ): Promise<{ result: typeof PASS | void; response: { status: number; body: unknown } | null }> {
    let response: { status: number; body: unknown } | null = null;
    const url = new URL(`http://localhost${pathWithQuery}`);
    const result = await handler({
      req: { headers } as unknown as IncomingMessage,
      res: {} as unknown as ServerResponse,
      url,
      path: url.pathname,
      method,
      auth,
      json: (_res, status, payload) => {
        response = { status, body: payload };
      },
      readBody: async () => body,
    });
    return { result, response };
  }

  return {
    call,
    cfg,
    mocks,
    idleTimer,
    usedBrowserSessions,
    transitioning,
    isProviderBusy: () => providerBusy,
    isLocalVmModeBusy: () => localVmModeBusy,
  };
}

describe("createConfigRoutes", () => {
  const savedAdminsEnv = process.env[SIGN_IN_ENV.admins];
  const savedOpenAiKeyEnv = process.env.OMB_OPENAI_API_KEY;

  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
    delete process.env[SIGN_IN_ENV.admins];
    delete process.env.OMB_OPENAI_API_KEY;
  });

  afterEach(() => {
    if (savedAdminsEnv === undefined) delete process.env[SIGN_IN_ENV.admins];
    else process.env[SIGN_IN_ENV.admins] = savedAdminsEnv;
    if (savedOpenAiKeyEnv === undefined) delete process.env.OMB_OPENAI_API_KEY;
    else process.env.OMB_OPENAI_API_KEY = savedOpenAiKeyEnv;
  });

  it("returns PASS for unmatched paths/methods and serves GET /api/config through configForAccess", async () => {
    const { call, mocks } = makeHarness();
    expect((await call("POST", "/api/config")).result).toBe(PASS);
    expect((await call("GET", "/api/other")).result).toBe(PASS);

    const status: ConfigStatus = { ok: true, masked: true };
    mocks.configStatus.mockReturnValueOnce(status);
    mocks.configForAccess.mockReturnValueOnce({ scoped: true });

    const { response } = await call("GET", "/api/config");
    expect(mocks.configForAccess).toHaveBeenCalledWith(status, DEFAULT_AUTH);
    expect(response).toEqual({ status: 200, body: { scoped: true } });
  });

  it("enforces hosted-model, cloud-home, sign-in env, and empty-patch refusals", async () => {
    const hosted = makeHarness({ deps: { hostedModels: true } });
    expect((await hosted.call("PATCH", "/api/config", { openai: { key: "sk-1" } })).response).toEqual({
      status: 403,
      body: { error: HOSTED_PROVIDER_SETTINGS_ERROR },
    });
    expect((await hosted.call("PATCH", "/api/config", { deepseek: { key: "sk-ds" } })).response).toEqual({
      status: 403,
      body: { error: HOSTED_PROVIDER_SETTINGS_ERROR },
    });
    await expect(hosted.call("PATCH", "/api/config", null)).rejects.toMatchObject({ status: 400 });

    const cloudHome = makeHarness({ deps: { cloudHome: true } });
    expect((await cloudHome.call("PUT", "/api/config", { signIn: { admins: ["a@example.test"] } })).response).toEqual({
      status: 403,
      body: expect.objectContaining({ code: "cloud_personal" }),
    });

    process.env[SIGN_IN_ENV.admins] = "fixed@example.test";
    const envPinned = makeHarness();
    expect((await envPinned.call("PATCH", "/api/config", { signIn: { admins: ["other@example.test"] } })).response).toEqual({
      status: 409,
      body: expect.objectContaining({ code: "signin_env" }),
    });
    delete process.env[SIGN_IN_ENV.admins];

    const empty = makeHarness();
    expect((await empty.call("PATCH", "/api/config", {})).response).toEqual({
      status: 400,
      body: { error: "nothing to save" },
    });
  });

  it("validates threadTitles.model, newBotDefaults, and automaticRecovery backup engine rules", async () => {
    const disabled = makeHarness();
    disabled.mocks.registryGet.mockReturnValueOnce(makeProvider({ enabled: false }));
    expect((await disabled.call("PATCH", "/api/config", { threadTitles: { model: MODEL_SELECTION } })).response).toEqual({
      status: 400,
      body: { error: "Enable the engine before selecting it for thread titles." },
    });

    const policyRefused = makeHarness();
    policyRefused.mocks.policyModelRefusal.mockReturnValueOnce("Blocked by organization policy");
    expect((await policyRefused.call("PATCH", "/api/config", { threadTitles: { model: MODEL_SELECTION } })).response).toEqual({
      status: 403,
      body: { error: "Blocked by organization policy", code: "managed_policy" },
    });

    const noGenerate = makeHarness();
    noGenerate.mocks.registryGet.mockReturnValueOnce(makeProvider({ generateText: undefined }));
    expect((await noGenerate.call("PATCH", "/api/config", { threadTitles: { model: MODEL_SELECTION } })).response).toEqual({
      status: 400,
      body: { error: "This engine cannot generate thread titles." },
    });

    const orgBlocked = makeHarness();
    expect((await orgBlocked.call("PATCH", "/api/config", {
      threadTitles: { model: { instanceId: "claude", model: "claude-blocked" } },
    })).response).toEqual({
      status: 400,
      body: { error: "This model is unavailable for thread titles." },
    });

    const badSkill = makeHarness();
    expect((await badSkill.call("PATCH", "/api/config", {
      newBotDefaults: {
        profile: {},
        skills: [{ name: "wrong-name", description: "Wrong", text: VALID_SKILL_MD, source: "local", enabled: true }],
      },
    })).response).toEqual({
      status: 400,
      body: { error: "Skill name does not match its contents" },
    });

    const recoveryDisabled = makeHarness();
    recoveryDisabled.mocks.registryGet.mockReturnValueOnce(makeProvider({ enabled: false }));
    expect((await recoveryDisabled.call("PATCH", "/api/config", {
      automaticRecovery: { enabled: true, backup: MODEL_SELECTION },
    })).response).toEqual({
      status: 400,
      body: { error: "Enable the backup engine before selecting it for recovery." },
    });
  });

  it("handles Team Cloud ownProfile short-circuit and ownHints personal-hint filtering", async () => {
    const refusedProfile = makeHarness({ deps: { ownProfile: vi.fn(() => false) } });
    expect((await refusedProfile.call("PATCH", "/api/config", { profile: { name: "Ada", email: "spoof@example.test" } })).response).toEqual({
      status: 403,
      body: { error: "Sign in to this team to have a profile." },
    });

    const ownProfile = vi.fn<NonNullable<ConfigRouteDeps["ownProfile"]>>(() => true);
    const savedProfile = makeHarness({ deps: { ownProfile } });
    const profileRes = await savedProfile.call("PATCH", "/api/config", {
      profile: { name: "Ada", email: "spoof@example.test", aboutMe: "Builds compilers" },
    });
    expect(ownProfile).toHaveBeenCalledWith(DEFAULT_AUTH, { name: "Ada", aboutMe: "Builds compilers" });
    expect(savedProfile.mocks.broadcast).toHaveBeenCalledTimes(1);
    expect(profileRes.response?.status).toBe(200);

    const ownHints = vi.fn<NonNullable<ConfigRouteDeps["ownHints"]>>(() => true);
    const savedHints = makeHarness({
      cfg: { onboarding: { hintsSeen: ["cloud-welcome-shown"] } },
      deps: { ownHints },
    });
    const hintsRes = await savedHints.call("PATCH", "/api/config", {
      onboarding: { hintsSeen: [CLOUD_WELCOME_DONE, "team-shared-tip"] },
    });
    expect(ownHints).toHaveBeenCalledWith(DEFAULT_AUTH, [CLOUD_WELCOME_DONE]);
    expect(hintsRes.response?.status).toBe(200);
    expect(savedHints.cfg.onboarding?.hintsSeen).toEqual(["team-shared-tip", "cloud-welcome-shown"]);
  });

  it("enforces busy lock, browser profile concurrency/control/pending-cleanup/busy-bot guards, and browser engine switch guard", async () => {
    const busyDeps = makeHarness({
      deps: { providerConfigBusy: { get: () => true, set: () => {} } },
    });
    expect((await busyDeps.call("PATCH", "/api/config", { computerName: "Desk" })).response).toEqual({
      status: 409,
      body: { error: "provider settings are already being updated" },
    });

    const stale = makeHarness({
      cfg: { browserProfiles: [{ id: "work", name: "Work", partitionId: "work" }] },
    });
    expect((await stale.call("PATCH", "/api/config", {
      browserProfiles: [],
      expectedBrowserProfiles: [{ id: "other", name: "Other" }],
    })).response).toEqual({
      status: 409,
      body: { error: "Browser profiles changed in another window. Review the refreshed list and try again." },
    });

    const heldDelete = makeHarness({
      cfg: { browserProfiles: [{ id: "work", name: "Work", partitionId: "work" }] },
    });
    heldDelete.mocks.browserHeldBy.mockReturnValueOnce("bot-1");
    expect((await heldDelete.call("PATCH", "/api/config", { browserProfiles: [] })).response).toEqual({
      status: 409,
      body: { error: "Release browser control before deleting its profile." },
    });

    const heldChoiceAfterAwait = makeHarness({
      cfg: { browserProfiles: [{ id: "work", name: "Work", partitionId: "work" }] },
    });
    let heldNow = false;
    heldChoiceAfterAwait.mocks.browserHeldBy.mockImplementation(() => (heldNow ? "person-1" : null));
    heldChoiceAfterAwait.mocks.deciderTestKey.mockImplementationOnce(async () => {
      heldNow = true;
      return { ok: true, provider: "jev", answers: { type: "yesno", p: 1 }, latencyMs: 1 };
    });
    expect((await heldChoiceAfterAwait.call("PATCH", "/api/config", {
      browserProfiles: [{ id: "work", name: "Work", browser: "chrome" }],
      decider: { key: "sk-decider" },
    })).response).toEqual({
      status: 409,
      body: { error: "Release browser control before changing its browser." },
    });

    const pendingReuse = makeHarness({ cfg: { browserProfiles: [] } });
    pendingReuse.mocks.hasPendingProfile.mockReturnValueOnce(true);
    expect((await pendingReuse.call("PATCH", "/api/config", {
      browserProfiles: [{ id: "work", name: "Work" }],
    })).response).toEqual({
      status: 409,
      body: { error: "the previous “Work” browser session is still being erased — wait before reusing it" },
    });

    const activeBotProfile = makeHarness({
      cfg: { browserProfiles: [{ id: "work", name: "Work", partitionId: "work" }] },
      bots: [makeBot({ name: "Scout", busy: true, browserProfile: "work" })],
    });
    expect((await activeBotProfile.call("PATCH", "/api/config", { browserProfiles: [] })).response).toEqual({
      status: 409,
      body: { error: "stop Scout's turn before removing its browser profile" },
    });

    const busySwitchEngine = makeHarness({
      cfg: { browserEngine: { engine: "agent-browser" } },
      bots: [makeBot({ name: "Scout", busy: true, browser: true })],
    });
    expect((await busySwitchEngine.call("PATCH", "/api/config", {
      browserEngine: { engine: "chrome" },
    })).response).toEqual({
      status: 409,
      body: { error: "stop Scout's turn before switching the browser" },
    });
  });

  it("enforces Local VM mode transition guards and Composio/Postiz/Decider key checks", async () => {
    const vmBusy = makeHarness({
      cfg: { localVm: { mode: "per-bot" } },
      deps: { localVmActiveThreads: { size: 1 } },
    });
    expect((await vmBusy.call("PATCH", "/api/config", { localVm: { mode: "shared" } })).response).toEqual({
      status: 409,
      body: { error: "stop Local VM turns and setup actions before changing the Local VM isolation mode" },
    });
    expect(vmBusy.isLocalVmModeBusy()).toBe(false);
    expect(vmBusy.isProviderBusy()).toBe(false);

    const vmNoRuntime = makeHarness({ cfg: { localVm: { mode: "per-bot" } } });
    vmNoRuntime.mocks.perBotLocalVmCountForModeChange.mockResolvedValueOnce(null);
    expect((await vmNoRuntime.call("PATCH", "/api/config", { localVm: { mode: "shared" } })).response).toEqual({
      status: 409,
      body: { error: "start the container runtime and delete every per-bot VM before switching to shared mode" },
    });

    const vmRemaining = makeHarness({ cfg: { localVm: { mode: "per-bot" } } });
    vmRemaining.mocks.perBotLocalVmCountForModeChange.mockResolvedValueOnce(2);
    expect((await vmRemaining.call("PATCH", "/api/config", { localVm: { mode: "shared" } })).response).toEqual({
      status: 409,
      body: { error: "delete the 2 per-bot Local VMs before switching to shared mode" },
    });

    const personalComposio = makeHarness();
    expect((await personalComposio.call("PATCH", "/api/config", { composio: { apiKey: "uak_secret_123" } })).response).toEqual({
      status: 400,
      body: expect.objectContaining({ code: "composio_personal_key" }),
    });

    const postizRefused = makeHarness({
      deps: {
        postiz: {
          configCheck: vi.fn(async () => ({ status: 400, code: "key_rejected" as const, error: "Bad Postiz key" })),
          configSaved: vi.fn(),
        },
      },
    });
    expect((await postizRefused.call("PATCH", "/api/config", { postiz: { key: "bad-key" } })).response).toEqual({
      status: 400,
      body: { error: "Bad Postiz key", code: "key_rejected" },
    });

    const deciderRejected = makeHarness();
    deciderRejected.mocks.deciderTestKey.mockResolvedValueOnce({ ok: false, provider: "jev", reason: "rejected" });
    expect((await deciderRejected.call("PATCH", "/api/config", {
      decider: { provider: "jev", key: "sk-bad" },
    })).response).toEqual({
      status: 400,
      body: expect.objectContaining({ code: "decider_rejected" }),
    });
  });

  it("resets voice selections on voice provider change, tombstones external secrets on disk, and runs post-save effects", async () => {
    let providerCall = 0;
    const postizSaved = vi.fn();
    const botWithProfile = makeBot({ id: "bot-1", browserProfile: "work" });
    const harness = makeHarness({
      cfg: {
        tts: { provider: "elevenlabs", voice: "old-voice", model: "old-model" },
        browserProfiles: [{ id: "work", name: "Work", partitionId: "work" }],
        localVm: { mode: "per-bot" },
        teammateSkills: "ask",
        maxTurnToolCalls: 40,
        defaultModelSelection: MODEL_SELECTION,
      },
      bots: [botWithProfile],
      providerConfigs: (): InstanceConfigMap => (++providerCall === 1 ? {} : { groq: { driver: "openai-compat" as const, config: { model: "llama" } } }),
      deps: {
        lendingEnabled: () => false,
        postiz: { configCheck: vi.fn(async () => null), configSaved: postizSaved },
      },
    });

    const { response } = await harness.call("PUT", "/api/config?secretStorage=external", {
      openai: { key: "sk-external-secret" },
      tts: { provider: "deepseek" },
      features: { browser: false },
      browserProfiles: [],
      localVm: { mode: "shared", idleTimeoutMinutes: 15 },
      signIn: { admins: ["owner@example.test"] },
      threads: { maxConcurrentPerBot: 4 },
      defaultModelSelection: null,
      teammateSkills: null,
      maxTurnToolCalls: null,
    });

    expect(response?.status).toBe(200);
    expect(harness.mocks.clearVoiceSelections).toHaveBeenCalledTimes(1);
    expect(harness.cfg.tts?.voice).toBe(DEFAULT_DEEPSEEK_VOICE);
    expect(harness.cfg.defaultModelSelection).toBeUndefined();
    expect(harness.cfg.teammateSkills).toBeUndefined();
    expect(harness.cfg.maxTurnToolCalls).toBeUndefined();

    const disk = JSON.parse(readFileSync(join(DATA_DIR, "config.json"), "utf8")) as { openai?: { key?: string } };
    expect(disk.openai?.key).toBe("");

    expect(harness.mocks.localVmModeChanging).toHaveBeenCalledTimes(1);
    expect(harness.mocks.localVmModeDone).toHaveBeenCalledTimes(1);
    expect(harness.idleTimer.setIdleMs).toHaveBeenCalledWith(600_000);
    expect(postizSaved).toHaveBeenCalledTimes(1);
    expect(harness.mocks.forgetSnapshots).toHaveBeenCalledTimes(1);
    expect(harness.mocks.revalidateEmailSessions).toHaveBeenCalledTimes(1);
    expect(harness.mocks.resyncOpenCodeProviderKeys).toHaveBeenCalledTimes(1);
    expect(harness.mocks.sharedComputersClose).toHaveBeenCalledTimes(1);
    expect(harness.mocks.sharedComputerControlClose).toHaveBeenCalledTimes(1);
    expect(harness.mocks.browserCloseAll).toHaveBeenCalledTimes(1);
    expect(harness.mocks.browserCloseForSession).toHaveBeenCalledTimes(1);
    expect(harness.mocks.patchBot).toHaveBeenCalledWith("bot-1", { browserProfile: undefined });
    expect(harness.mocks.prepareCleanup).toHaveBeenCalledWith("profile", "work", "work");
    expect(harness.mocks.commitCleanup).toHaveBeenCalledTimes(1);
    expect(harness.mocks.ensureCleanup).toHaveBeenCalledTimes(1);
    expect(harness.mocks.revokeEngineCapabilities).toHaveBeenCalledWith(new Set(["groq"]));
    expect(harness.mocks.reloadProviders).toHaveBeenCalledTimes(1);
    expect(harness.mocks.drainQueuedSends).toHaveBeenCalledTimes(1);
    expect(harness.mocks.broadcast).toHaveBeenCalledTimes(1);
    expect(harness.isProviderBusy()).toBe(false);
    expect(harness.isLocalVmModeBusy()).toBe(false);
  });

  it("allows paired phone profile photo, About me, safe feature switches, and image/video model choices while refusing other settings", async () => {
    const harness = makeHarness();
    const phoneAuth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"], companionDevice: "phone-1" };
    const phoneHeaders = { "x-openmausbot-companion": "1" };

    for (const allowed of [
      { profile: { avatarUrl: "/api/attachments/photo.png" } },
      { profile: { aboutMe: "I work nights." } },
      { features: { skillsLibrary: true } },
      { imageGen: { primary: { provider: "openai", model: "gpt-image-2" }, maxPerTurn: 3, complexity: "low" } },
      { videoGen: { provider: "xai", model: "grok-imagine-video-1.5", maxPerTurn: 4, dailyUsd: 10 } },
    ]) {
      const { response } = await harness.call("PUT", "/api/config", allowed, phoneAuth, phoneHeaders);
      expect(response?.status, JSON.stringify(allowed)).toBe(200);
    }

    for (const refused of [
      { profile: { name: "Someone else" } },
      { profile: { aboutMe: "x", email: "someone@example.com" } },
      { features: { phonePush: false } },
      { privacy: { offTheGrid: true } },
      { imageGen: { key: "k" } },
      { imageGen: { primary: { provider: "custom", model: "m", url: "https://evil.test" } } },
      { videoGen: { key: "k" } },
      { signIn: { admins: [] } },
    ]) {
      const { response } = await harness.call("PATCH", "/api/config", refused, phoneAuth, phoneHeaders);
      expect(response?.status, JSON.stringify(refused)).toBe(403);
    }
  });

  it("clears browserRouting from both disk and running cfg when patched to null or normalized empty", async () => {
    const harness = makeHarness();
    const setRes = await harness.call("PUT", "/api/config", {
      browserRouting: {
        noLogin: "built-in",
        rules: [{ match: "public.example", target: "built-in" }],
      },
    });
    expect(setRes.response?.status).toBe(200);
    expect(harness.cfg.browserRouting).toEqual({
      noLogin: "built-in",
      rules: [{ match: "public.example", target: "built-in" }],
    });

    const clearRes = await harness.call("PUT", "/api/config", { browserRouting: null });
    expect(clearRes.response?.status).toBe(200);
    expect(harness.cfg.browserRouting).toBeUndefined();
    expect("browserRouting" in harness.cfg).toBe(false);
    const onDisk = JSON.parse(readFileSync(join(DATA_DIR, "config.json"), "utf8")) as Record<string, unknown>;
    expect(onDisk.browserRouting).toBeUndefined();

    // Setting again then normalizing to empty ({ noLogin: "default", rules: [] }) also removes both memory and disk keys.
    expect((await harness.call("PUT", "/api/config", { browserRouting: { noLogin: "built-in" } })).response?.status).toBe(200);
    expect(harness.cfg.browserRouting).toEqual({ noLogin: "built-in" });
    expect((await harness.call("PUT", "/api/config", { browserRouting: { noLogin: "default", rules: [] } })).response?.status).toBe(200);
    expect(harness.cfg.browserRouting).toBeUndefined();
    expect("browserRouting" in harness.cfg).toBe(false);
  });
});
