// @vitest-environment happy-dom
// The first run: two screens, then the chat. Meeting the app (and connecting an AI when none works), then the Chief of
// Staff over the app; what it saves, where it lands, and what a reload or a replay does.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { introStaged, stageIntro, useChiefStepOpen } from "@/lib/default-bot";
import { setLocale } from "@/lib/i18n";
import { WHATS_NEW_NOTICE } from "@/lib/notices";
import { EMPTY_ONBOARDING, MET_CHIEF_HINT, WELCOME_VERSION } from "@/lib/onboarding";
import { saveWelcomeDraft } from "@/lib/welcome-draft";
import type { InstanceInfo } from "@/state/store";

const f = vi.hoisted(() => ({ state: {} as Record<string, unknown>, dispatch: vi.fn(), api: vi.fn(), landed: vi.fn(), onDone: vi.fn(),
  checks: [] as string[], check: (): Promise<object> => Promise.resolve({ ok: true }), refreshInstances: vi.fn(async () => {}) }));
vi.mock("@/state/store", () => ({ useStore: () => ({ state: f.state, dispatch: f.dispatch, refreshInstances: f.refreshInstances, refreshModels: async () => {} }), api: f.api, ApiError: class extends Error {} }));
vi.mock("@/lib/analytics", () => ({ track: vi.fn(), setEmailGateDone: vi.fn() }));
vi.mock("@/components/Avatar", () => ({ BotAvatar: () => null, MausAvatar: () => null }));
vi.mock("@/components/mascot-clock", () => ({ usePrefersReducedMotion: () => true }));
vi.mock("@/components/EngineSetup", async (original) => {
  const { createElement: h } = await import("react");
  return { ...(await original<typeof import("@/components/EngineSetup")>()),
    EngineSetup: ({ instance }: { instance: InstanceInfo }) => h("div", { "data-engine-setup": instance.instanceId }) };
});
vi.mock("@/lib/default-bot", async (original) => ({ ...(await original<typeof import("@/lib/default-bot")>()), useViewerEmail: () => null }));
vi.mock("@/lib/mausbot-landing", () => ({ FLIGHT_MS: 700, landInSidebar: (input: { botId: string; commit: () => void }) => { f.landed(input.botId); input.commit(); } }));
const { WelcomeFlow } = await import("./WelcomeFlow");
const { CHIEF_FADE_MS, CHIEF_GUARD_MS } = await import("./ChiefIntro");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const claude = (ready: boolean, aiTest?: InstanceInfo["aiTest"]): InstanceInfo => ({
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", install: { docsUrl: "https://example.test" },
  snapshot: { state: ready ? "available" : "unavailable", authenticated: ready }, models: { default: "m", options: [] }, ...(aiTest ? { aiTest } : {}),
});
const freeOpenCode: InstanceInfo = {
  instanceId: "opencodeGo", driverKind: "opencodeGo", displayName: "OpenCode", install: { docsUrl: "https://example.test" },
  snapshot: { state: "available", authenticated: true, freeFallback: true }, models: { default: "opencode/big-pickle", options: [] }, aiTest: "passed",
};
const notInstalledOpenCode = { ...freeOpenCode, snapshot: { state: "unavailable" }, aiTest: undefined,
  install: { docsUrl: "https://example.test", server: { standalone: { version: "1", downloadBytes: 1 } } } } as InstanceInfo;
const signIn = (): InstanceInfo => ({ ...claude(false), snapshot: { state: "available", authenticated: false }, authentication: { method: "paste-code" } } as InstanceInfo);
const maus = { id: "maus", threadId: "t", name: "MausBot", title: "", description: "", notifications: true, color: "chrome", unread: false,
  modelSelection: { instanceId: "claude", model: "m" }, messages: [], defaultBot: {}, chiefOfStaff: true };

let host: HTMLDivElement, root: Root;
let chiefStep = false;
function Watch() {
  chiefStep = useChiefStepOpen();
  return null;
}
const text = () => host.textContent ?? "";
const button = (label: string) => [...host.querySelectorAll("button")].find((node) => node.textContent === label);
const press = async (label: string) => { await act(async () => { button(label)!.click(); }); };
const tick = async (ms: number) => { await act(async () => { vi.advanceTimersByTime(ms); }); };
const key = async (name: string) => {
  const screen = host.querySelector<HTMLElement>("[data-welcome]")!;
  await act(async () => { screen.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })); });
};
const show = async (extra: Record<string, unknown> = {}) => {
  await act(async () => { root.render([createElement(Watch, { key: "w" }), createElement(WelcomeFlow, { key: "f", onDone: f.onDone, ...extra })]); });
};
/** Next, the first screen's 100 ms fade, and the Chief dialog's input guard. */
const toChief = async (label = "Next") => {
  await press(label);
  await tick(100);
  await tick(CHIEF_GUARD_MS);
};
const saved = () => f.api.mock.calls.filter(([path, init]) => path === "/api/config" && init?.method === "PUT").map(([, init]) => JSON.parse(init.body));
const memoryStorage = () => {
  const values = new Map<string, string>();
  return { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => void values.set(k, String(v)), removeItem: (k: string) => void values.delete(k), clear: () => values.clear() };
};

beforeEach(() => {
  vi.useFakeTimers();
  HTMLElement.prototype.animate = vi.fn(() => ({ onfinish: null, oncancel: null, cancel() {} }) as unknown as Animation);
  setLocale("en");
  vi.stubGlobal("localStorage", memoryStorage());
  vi.stubGlobal("sessionStorage", memoryStorage());
  f.dispatch.mockReset();
  f.landed.mockReset();
  f.onDone.mockReset();
  f.api.mockReset();
  f.checks = [];
  f.check = () => Promise.resolve({ ok: true });
  f.api.mockImplementation(async (path: string, init?: { body?: string }) => {
    if (path.endsWith("/check")) { f.checks.push(path); return f.check(); }
    return path === "/api/instances" ? { instances: f.state.instances } : JSON.parse(init?.body ?? "{}");
  });
  f.state = { instances: [claude(true)], config: { onboarding: EMPTY_ONBOARDING, profile: { name: "" } }, bots: [maus], cloudAdd: null };
  stageIntro(null);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("a new install's first run", () => {
  it("is two screens with an AI already working: Next, then Create, and it lands in the Chief's chat", async () => {
    await show();
    expect(host.querySelector("h1")?.textContent).toBe("Meet MausBot");
    expect(host.querySelector("[data-demo-composer]")?.textContent, "reduced motion shows the whole sentence").toContain("Hand off any task to your team of bots");
    for (const gone of ["Step 1", "Back", "Skip", "Your name", "Connect an AI", "Set up later"]) expect(text()).not.toContain(gone);
    expect(button("Next")!.disabled).toBe(false);

    await press("Next");
    expect(host.querySelector("[data-welcome]")?.getAttribute("data-welcome"), "the first screen fades out first").toBe("meet");
    await tick(100);
    expect(host.querySelector("[role=dialog]")?.textContent).toContain("Introducing your Chief of Staff");
    expect(host.querySelector("[data-welcome]")!.className).toContain("ui-scrim");
    expect(chiefStep, "the app behind it is the empty shell").toBe(true);
    expect(button("Choose an existing bot"), "no bots of the person's own yet").toBeUndefined();

    await tick(CHIEF_GUARD_MS);
    await press("Create Chief of Staff");
    expect(f.landed).toHaveBeenCalledWith("maus");
    expect(f.dispatch).toHaveBeenCalledWith({ type: "updateBot", botId: "maus", patch: { welcomed: true } });
    await tick(CHIEF_FADE_MS);
    expect(f.onDone).toHaveBeenCalledExactlyOnceWith("maus");
    expect(introStaged("maus"), "its first messages arrive one at a time").toBe(true);
    await act(async () => {});
    expect(saved()).toEqual([{ onboarding: expect.objectContaining({ version: WELCOME_VERSION, hintsSeen: [MET_CHIEF_HINT] }) }]);
  });

  it("counts an AI once it answered one tiny test message, and never before", async () => {
    await show();
    expect(f.checks).toEqual(["/api/instances/claude/check"]);
    expect(button("Next")!.disabled).toBe(false);
    expect(host.querySelector("[data-sign-in]")).toBeNull();
  });

  it("comes back to the second screen after a reload there", async () => {
    saveWelcomeDraft({ beat: "chief" });
    await show();
    expect(text()).toContain("Introducing your Chief of Staff");
  });
});

describe("the Chief step", () => {
  const finishesAtNext = async () => {
    await show();
    await press("Next");
    await tick(100);
    expect(text()).not.toContain("Introducing your Chief of Staff");
    expect(f.onDone).toHaveBeenCalledExactlyOnceWith(null);
    expect(chiefStep).toBe(false);
  };

  it("is skipped once MausBot has met the person", async () => {
    f.state = { ...f.state, bots: [{ ...maus, welcomed: true }] };
    await finishesAtNext();
  });

  it("is skipped where another bot is already the Chief", async () => {
    f.state = { ...f.state, bots: [{ ...maus, chiefOfStaff: false }, { ...maus, id: "research", threadId: "r", name: "Research", defaultBot: undefined, chiefOfStaff: true }] };
    await finishesAtNext();
  });

  it("is skipped where there is no MausBot", async () => {
    f.state = { ...f.state, bots: [] };
    await finishesAtNext();
  });
});

describe("What's new", () => {
  it("is left for a later launch by a first run on a desktop that sells the Cloud: everyone who installs sees it once", async () => {
    const seen = vi.fn(async () => {});
    vi.stubGlobal("ogb", { remoteClient: { active: false }, cloudAccount: { offer: vi.fn() }, desktopNotices: { seen } });
    await show();
    await toChief();
    await press("Create Chief of Staff");
    await tick(CHIEF_FADE_MS);
    await act(async () => {});
    expect(seen).not.toHaveBeenCalled();
    expect(saved()[0].onboarding.hintsSeen).toEqual([MET_CHIEF_HINT]);
    expect(localStorage.getItem(WHATS_NEW_NOTICE)).toBeNull();
  });
});

describe("with no AI working yet", () => {
  it("keeps the screen's shape: the pill signs in, and the line under it offers other ways or later", async () => {
    f.state = { ...f.state, instances: [signIn()] };
    await show();
    expect(host.querySelector("h1")?.textContent).toBe("Meet MausBot");
    expect(button("Next")).toBeUndefined();
    expect(button("Sign in with Claude")).toBeDefined();
    expect(button("Other ways to connect")).toBeDefined();
    expect(host.querySelector("[data-engine-setup]"), "no setup card on the screen itself").toBeNull();
    await toChief("Set up later");
    expect(text()).toContain("Introducing your Chief of Staff");
  });

  it("offers Claude, ChatGPT and OpenCode as equal pills, Claude first and the one Enter presses", async () => {
    const plan = { instanceId: "chatgpt", driverKind: "codex", displayName: "ChatGPT plan", install: { docsUrl: "https://example.test" },
      snapshot: { state: "available", authenticated: false }, authentication: { method: "browser-pkce" }, models: { default: "m", options: [] } } as InstanceInfo;
    f.state = { ...f.state, instances: [signIn(), plan, notInstalledOpenCode] };
    await show();
    const pills = [...host.querySelectorAll("[data-first-ais] button")].map((node) => node.textContent);
    expect(pills).toEqual(["Sign in with Claude", "Sign in with ChatGPT", "Install OpenCode"]);
    expect([...host.querySelectorAll("[data-primary]")].map((node) => node.textContent), "one primary pill").toEqual(["Sign in with Claude"]);
    expect(button("Other ways to connect")).toBeDefined();
    expect(button("Set up later")).toBeDefined();
  });

  it("says Set up ChatGPT, not Install, while Codex isn't on this computer yet", async () => {
    const plan = { instanceId: "chatgpt", driverKind: "codex", displayName: "ChatGPT plan", snapshot: { state: "unavailable" },
      install: { docsUrl: "https://example.test", server: { package: "@openai/codex" } }, authentication: { method: "browser-pkce" }, models: { default: "m", options: [] } } as InstanceInfo;
    const claudeToInstall = { ...claude(false), install: { docsUrl: "https://example.test", server: { package: "@anthropic-ai/claude-code" } } } as InstanceInfo;
    f.state = { ...f.state, instances: [claudeToInstall, plan, { ...plan, instanceId: "codex", install: { docsUrl: "https://example.test" } }] };
    await show();
    expect([...host.querySelectorAll("[data-first-ais] button")].map((node) => node.textContent)).toEqual(["Install Claude", "Set up ChatGPT"]);
    await press("Set up ChatGPT");
    expect(f.api).toHaveBeenCalledWith("/api/instances/chatgpt/install", { method: "POST" });
    // Without an install the app can run, it opens the dialog under the same label.
    f.state = { ...f.state, instances: [claudeToInstall, { ...plan, install: { docsUrl: "https://example.test" } }] };
    await show();
    await press("Set up ChatGPT");
    expect(host.querySelector("[data-connect-ai]")).not.toBeNull();
  });

  it("installs OpenCode from its pill and counts its free model once it answered, since the person picked it", async () => {
    f.state = { ...f.state, instances: [signIn(), notInstalledOpenCode] };
    await show();
    await press("Install OpenCode");
    expect(f.api).toHaveBeenCalledWith("/api/instances/opencodeGo/install", { method: "POST" });
    // Installed, still listing its models: its pill waits.
    f.state = { ...f.state, instances: [signIn(), { ...freeOpenCode, snapshot: { state: "available", authenticated: true }, models: { default: "", options: [] }, aiTest: undefined }] };
    await show();
    expect(button("Waiting for OpenCode…")).toBeDefined();
    expect(button("Next")).toBeUndefined();
    expect(f.checks).toEqual([]);
    f.state = { ...f.state, instances: [signIn(), { ...freeOpenCode, aiTest: undefined }] };
    await show();
    await act(async () => {});
    expect(f.checks).toEqual(["/api/instances/opencodeGo/check"]);
    expect(text()).toContain("Connected to OpenCode");
    expect(button("Next")!.disabled).toBe(false);
  });

  it("uses an OpenCode that already works once its pill is pressed, and not before", async () => {
    f.state = { ...f.state, instances: [freeOpenCode, claude(false)] };
    await show();
    expect(button("Next")).toBeUndefined();
    await press("Connect OpenCode");
    await act(async () => {});
    expect(text()).toContain("Connected to OpenCode");
    expect(button("Next")!.disabled).toBe(false);
  });

  it("says OpenCode is free before it is picked, how much has downloaded after, and offers to try again when it fails", async () => {
    let fail!: (cause: Error) => void;
    f.api.mockImplementation((path: string, init?: { method?: string }) => {
      if (!path.endsWith("/install")) return Promise.resolve({});
      if (init?.method === "POST") return new Promise((_, reject) => { fail = reject; });
      return Promise.resolve({ installing: true, step: { phase: "downloading", bytes: 41_200_000, total: 122_641_607 } });
    });
    f.state = { ...f.state, instances: [signIn(), notInstalledOpenCode] };
    await show();
    expect(host.querySelector("[data-first-ais]")!.textContent).toContain("Free models, no account needed.");
    await press("Install OpenCode");
    expect(button("Downloading… 41 of 123 MB")).toBeDefined();
    await act(async () => fail(new Error("The OpenCode download stopped partway. Check the internet connection and try again.")));
    expect(host.querySelector("[role=alert]")?.textContent).toContain("The OpenCode download stopped partway.");
    await press("Try again");
    expect(f.api.mock.calls.filter(([path, init]) => path.endsWith("/install") && init?.method === "POST")).toHaveLength(2);
    expect(button("Downloading… 41 of 123 MB")).toBeDefined();
    expect(host.querySelector("[role=alert]")).toBeNull();
  });

  it("opens every other way in the Connect an AI dialog, where OpenCode's free model is only a backup", async () => {
    f.state = { ...f.state, instances: [freeOpenCode, claude(false)] };
    await show();
    expect(button("Connect Claude"), "an AI set up in Terminal opens the dialog").toBeDefined();
    expect(f.checks).toEqual([]);
    await press("Other ways to connect");
    const dialog = host.querySelector("[data-connect-ai]")!;
    expect(dialog.textContent).toContain("Connect an AI");
    expect(dialog.textContent).toContain("OpenCode's free model is ready as a backup");
    expect(dialog.querySelector('[data-engine-setup="claude"]')).not.toBeNull();
    await act(async () => { dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(host.querySelector("[data-connect-ai]")).toBeNull();
    expect(text(), "Escape closed the dialog only").toContain("Meet MausBot");
  });

  it("says why an AI didn't answer its test, under the pill and in the dialog with Check again", async () => {
    f.state = { ...f.state, instances: [freeOpenCode, claude(true, "failed")] };
    await show();
    expect(host.querySelector("[role=alert]")?.textContent).toContain("Claude");
    await press("Other ways to connect");
    expect(host.querySelector("[data-connect-ai] [data-ai-silent]")).not.toBeNull();
  });

  describe("after a failed test message", () => {
    const failed = (aiTestReason: InstanceInfo["aiTestReason"], aiTestError: string): InstanceInfo =>
      ({ ...claude(true, "failed"), access: "subscription", authentication: { method: "paste-code" }, aiTestReason, aiTestError } as InstanceInfo);
    const signedOut = "Claude isn't signed in on this computer anymore. Sign in again, then check again.";
    const alert = () => host.querySelector("[role=alert]")?.textContent ?? "";

    it.each([["usage_limit", "Your Claude usage limit has been reached."], ["timeout", "Claude didn't answer within 90 seconds."]] as const)(
      "%s: Check again sends a new test message, shows that it waits, and says why again or goes on", async (reason, error) => {
        f.state = { ...f.state, instances: [failed(reason, error)] };
        await show();
        expect(alert()).toContain(error);
        expect(f.checks).toEqual([]);
        let answer!: (value: object) => void;
        f.check = () => new Promise((resolve) => { answer = resolve; });
        await press("Check again");
        expect(f.checks).toEqual(["/api/instances/claude/check"]);
        expect(alert()).toBe("");
        await act(async () => { answer({ ok: false, reason, error }); });
        expect(alert()).toContain(error);
        await press("Check again");
        await act(async () => { answer({ ok: true }); });
        expect(f.checks).toHaveLength(2);
        expect(button("Next")!.disabled).toBe(false);
      });

    it("signed out: offers the sign-in in place, though the AI list still reads signed in, and tests again after it", async () => {
      f.state = { ...f.state, instances: [failed("signed_out", signedOut)] };
      const respond = f.api.getMockImplementation()!;
      f.api.mockImplementation(async (path: string, init?: { body?: string }) =>
        path.endsWith("/auth/start") ? { auth: { phase: "waiting", flowId: "one", authorizationUrl: null } } : path.endsWith("/auth/complete") ? { ok: true } : respond(path, init));
      await show();
      expect(alert()).toContain(signedOut);
      await press("Sign in with Claude");
      expect(f.checks, "no test before the sign-in is done").toEqual([]);
      const field = host.querySelector<HTMLInputElement>("[data-sign-in=paste] input")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "the-code");
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => { field.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
      expect(f.api).toHaveBeenCalledWith("/api/instances/claude/auth/complete", { method: "POST", body: JSON.stringify({ flowId: "one", code: "the-code" }) });
      expect(f.checks).toEqual(["/api/instances/claude/check"]);
      expect(button("Next")!.disabled).toBe(false);
    });

    it("signed out: Other ways to connect lists its sign-in too", async () => {
      f.state = { ...f.state, instances: [failed("signed_out", signedOut)] };
      await show();
      await press("Other ways to connect");
      expect(host.querySelector('[data-connect-ai] [data-engine-setup="claude"]')).not.toBeNull();
    });
  });

  it("leaves the AI out for one that answered the server's own test", async () => {
    f.state = { ...f.state, instances: [freeOpenCode, claude(true, "passed")] };
    await show();
    expect(button("Next")!.disabled).toBe(false);
    expect(f.checks).toEqual([]);
  });

  it("doesn't count an AI that offers no model yet, such as OpenCode still listing its models", async () => {
    f.state = { ...f.state, instances: [{ ...freeOpenCode, snapshot: { state: "available", authenticated: true }, models: { default: "", options: [] }, aiTest: undefined }, claude(false)] };
    await show();
    expect(button("Next")).toBeUndefined();
    expect(f.checks).toEqual([]);
  });

  it("turns the pill into Next once the AI connects, with the confirmation above it", async () => {
    f.state = { ...f.state, instances: [claude(false)] };
    await show();
    f.state = { ...f.state, instances: [claude(true)] };
    await show();
    await act(async () => {});
    expect(text()).toContain("Connected to Claude");
    expect(button("Next")!.disabled).toBe(false);
    expect(button("Set up later")).toBeUndefined();
  });

  it("moves on with Escape, and Enter presses the pill, never past an AI still to connect", async () => {
    f.state = { ...f.state, instances: [claude(false)] };
    await show();
    await key("Enter");
    expect(host.querySelector("[data-connect-ai]"), "Enter pressed Connect Claude").not.toBeNull();
    expect(text()).toContain("Meet MausBot");
    await act(async () => { host.querySelector("[data-connect-ai]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await key("Escape");
    await tick(100);
    expect(text()).toContain("Introducing your Chief of Staff");
  });
});

describe("other first runs", () => {
  it("gives a hosted place's admin the first screen only, then the chat", async () => {
    await show({ hosted: true });
    expect(text()).toContain("This is your team's shared MausBot");
    await press("Next");
    expect(text()).not.toContain("Introducing your Chief of Staff");
    expect(f.onDone).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("a replay from Settings records nothing about a first chat", async () => {
    f.state = { ...f.state, config: { onboarding: { ...EMPTY_ONBOARDING, completedAt: "2026-09-01T00:00:00.000Z", version: WELCOME_VERSION } } };
    await show({ replay: true });
    await toChief();
    await press("Create Chief of Staff");
    await tick(CHIEF_FADE_MS);
    await act(async () => {});
    expect(saved()[0].onboarding).not.toHaveProperty("hintsSeen");
    expect(introStaged("maus"), "a replay lands in a chat that may be long under way").toBe(false);
  });

  it("offers returning desktop users a sign-in and device-sync branch from MeetScreen with clean back/continue navigation", async () => {
    const tailnetPeers = vi.fn(async () => ({ scannedAt: 1000, tailnetReady: true, peers: [] }));
    vi.stubGlobal("ogb", {
      remoteClient: { active: false },
      workspaces: { tailnetPeers },
    });
    await show();
    const syncBtn = host.querySelector<HTMLButtonElement>("[data-welcome-sync-devices]");
    expect(syncBtn).not.toBeNull();
    await act(async () => {
      syncBtn!.click();
      await Promise.resolve();
    });
    expect(host.querySelector('[data-welcome="devices"]')).not.toBeNull();
    expect(host.querySelector('[data-welcome-devices="sync"]')).not.toBeNull();

    // Escape returns cleanly to MeetScreen.
    await key("Escape");
    expect(host.querySelector('[data-welcome="meet"]')).not.toBeNull();

    // Re-enter devices branch and choose "Set up this computer instead" -> goes straight to Chief.
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-welcome-sync-devices]")!.click();
      await Promise.resolve();
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-devices-continue-local]")!.click();
    });
    await tick(100);
    expect(host.querySelector('[data-welcome="chief"]')).not.toBeNull();
  });
});
