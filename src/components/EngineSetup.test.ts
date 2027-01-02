// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { downloadLine, EngineSetup, EngineUpdateNotice, installCommandFor, needsCli, needsSignIn, useInstallStep } from "./EngineSetup";
import { engineStatus } from "./ModelPickerFull";
import { BotEditorStore, initialState, StoreProvider, type InstanceInfo, type useStore } from "@/state/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setLocale("en");
});

it("chooses the server installer when the client OS differs (remote or browser)", () => {
  vi.stubGlobal("window", { ogb: { platform: "win32", remoteClient: { active: true }, openInstallTerminal: async () => true } });
  expect(installCommandFor({ platform: "linux", command: { linux: "linux-install", win32: "windows-install" } })).toBe("linux-install");
  vi.stubGlobal("window", { ogb: { platform: "win32" } });
  expect(installCommandFor({ platform: "linux", command: { linux: "linux-install", win32: "windows-install" } })).toBe("linux-install");
  expect(installCommandFor({ platform: "linux", command: { win32: "windows-only" } })).toBeNull();
});

it("chooses the Windows installer on a local Windows desktop when the server is Windows too", () => {
  vi.stubGlobal("window", {
    ogb: { platform: "win32", remoteClient: { active: false }, openInstallTerminal: async () => true },
  });
  expect(installCommandFor({
    platform: "win32",
    command: {
      darwin: "curl -fsSL https://cli.devin.ai/install.sh | bash",
      linux: "curl -fsSL https://cli.devin.ai/install.sh | bash",
      win32: "powershell -NoProfile -ExecutionPolicy Bypass -Command \"irm https://static.devin.ai/cli/setup.ps1 | iex\"",
    },
  })).toContain("setup.ps1");
  expect(installCommandFor({
    platform: "win32",
    command: { darwin: "curl", linux: "curl", win32: "powershell-install" },
  })).toBe("powershell-install");
});

function instance(snapshot: InstanceInfo["snapshot"]): InstanceInfo {
  return {
    instanceId: "kimi",
    driverKind: "kimiAgent",
    displayName: "Kimi",
    models: { default: "kimi-code/k3", options: [] },
    snapshot,
  };
}

describe("needsCli / needsSignIn", () => {
  it("treats a missing binary as a CLI install, not a sign-in", () => {
    const missing = instance({ state: "unavailable", reason: "`kimi` CLI not found" });
    expect(needsCli(missing)).toBe(true);
    expect(needsSignIn(missing)).toBe(false);
  });

  it("lets Custom inject run when the CLI is installed but unsigned-in", () => {
    const unsigned = instance({ state: "available", authenticated: false, version: "0.36.1" });
    expect(needsCli(unsigned)).toBe(false);
    expect(needsSignIn(unsigned)).toBe(true);
  });

  it("is ready for inject when the CLI is present", () => {
    const ready = instance({ state: "available", authenticated: true, version: "0.36.1" });
    expect(needsCli(ready)).toBe(false);
    expect(needsSignIn(ready)).toBe(false);
  });
});

describe("managed engine setup errors", () => {
  function managed(snapshot: InstanceInfo["snapshot"]): InstanceInfo {
    return {
      ...instance(snapshot),
      instanceId: "antigravity",
      driverKind: "antigravityAgent",
      displayName: "Antigravity",
      install: { managed: { label: "Install official Antigravity", downloadBytes: 1024 } },
    };
  }

  function render(engine: InstanceInfo): string {
    vi.stubGlobal("window", { ogb: { platform: "darwin" } });
    return renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine })));
  }

  it("shows profile failures without claiming the runtime is missing", () => {
    const reason = "Cannot write Antigravity profile settings (EACCES).";
    const engine = managed({ state: "unavailable", reason });
    const markup = render(engine);
    expect(markup).toContain(reason);
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("Install Google Antigravity CLI");
    expect(engineStatus(engine)).toBe("Setup required");
    expect(markup).not.toMatch(/CLI not found|Not installed/);
  });

  it("renders an initialization failure reported by the snapshot", () => {
    const engine = managed({ state: "unavailable", reason: "initialize timed out." });
    expect(render(engine)).toContain("initialize timed out.");
    expect(engineStatus(engine)).toBe("Setup required");
  });

  it("preserves the installed engine's sign-in flow", () => {
    const engine = managed({ state: "available", authenticated: false, version: "1.1.1" });
    const markup = render(engine);
    expect(engineStatus(engine)).toBe("Sign-in required");
    expect(markup).toContain("Sign in with Google");
    expect(markup).not.toContain("Install Google Antigravity CLI");
  });
});

describe("engines set up with a key in Settings", () => {
  it("opens Settings → API keys instead of offering a terminal command", () => {
    vi.stubGlobal("window", { ogb: { platform: "darwin" } });
    const engine: InstanceInfo = {
      ...instance({ state: "unavailable", reason: "No API key — open Settings → API keys." }),
      instanceId: "openaiCompat",
      driverKind: "openai-compat",
      displayName: "Other (OpenAI-compatible)",
      install: { docsUrl: "https://openrouter.ai/keys", settings: "connections" },
    };
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine })));
    expect(markup).toContain("Other (OpenAI-compatible) needs an API key");
    expect(markup).toContain("Open AI › Other services");
    expect(markup).not.toContain("Open install in Terminal");
    expect(markup).not.toContain("config.json");
  });

  it("still offers the install when a key engine's own CLI is missing, and the key once it is installed", () => {
    vi.stubGlobal("window", { ogb: { platform: "darwin" } });
    const dsh = (snapshot: InstanceInfo["snapshot"]): InstanceInfo => ({
      ...instance(snapshot),
      instanceId: "deepseek",
      driverKind: "deepseekAgent",
      displayName: "DeepSeek Harness",
      install: {
        command: { linux: "npm install -g @deepseek-ai/dsh", darwin: "npm install -g @deepseek-ai/dsh", win32: "npm install -g @deepseek-ai/dsh" },
        docsUrl: "https://github.com/deepseek-ai/deepseek-harness",
        needsNode: true,
        settings: "connections",
      },
    });
    const missing = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: dsh({ state: "unavailable", reason: "dsh not found" }) })));
    expect(missing).toContain("npm install -g @deepseek-ai/dsh");
    expect(missing).not.toContain("needs an API key");
    const keyless = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: dsh({ state: "available", authenticated: false, version: "0.2.1" }) })));
    expect(keyless).toContain("DeepSeek Harness needs an API key");
    expect(keyless).toContain('data-key-row="deepseek"');
    expect(keyless).not.toContain("Terminal");
    // No key is saved, so nothing was rejected.
    expect(keyless).not.toContain("rejected the saved key");
  });
});

describe("install from Settings on the server", () => {
  function npmEngine(snapshot: InstanceInfo["snapshot"], server = true): InstanceInfo {
    return {
      ...instance(snapshot),
      install: {
        command: { linux: "npm install -g kimi-fixture", darwin: "npm install -g kimi-fixture", win32: "npm install -g kimi-fixture" },
        needsNode: true,
        signInCommand: "kimi login",
        ...(server ? { server: { package: "kimi-fixture" } } : {}),
      },
    };
  }
  function render(engine: InstanceInfo): string {
    vi.stubGlobal("window", { ogb: { platform: "linux" } });
    return renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine })));
  }

  it("offers one click on the server and keeps the terminal command behind a disclosure", () => {
    const markup = render(npmEngine({ state: "unavailable", reason: "`kimi` CLI not found" }));
    expect(markup).toContain("Install Kimi here");
    expect(markup).toContain("as its own user");
    expect(markup).toContain("Prefer a terminal?");
    expect(markup).toContain("npm install -g kimi-fixture");
    expect(markup).not.toContain("needs");
  });

  it("keeps a quiet setup's probe reason behind Details, in plain grey, never as an alert", () => {
    vi.stubGlobal("window", { ogb: { platform: "linux" } });
    const reason = "`kimi` isn't installed, or isn't on this app's PATH.";
    const engine = npmEngine({ state: "unavailable", reason });
    const quiet = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine, quiet: true })));
    expect(quiet).toMatch(/<details data-engine-setup-reason="true" class="[^"]*text-ink-tertiary"><summary[^>]*>Details<\/summary><p[^>]*>`kimi` isn&#x27;t installed/);
    expect(quiet).not.toContain('role="alert"');
    expect(quiet).not.toContain("text-danger");
    expect(quiet).toContain("Install Kimi here");
    expect(render(engine)).toMatch(/role="alert" class="[^"]*text-danger">`kimi` isn&#x27;t installed/);
  });

  it("falls back to the terminal command when the server cannot install", () => {
    const markup = render(npmEngine({ state: "unavailable", reason: "`kimi` CLI not found" }, false));
    expect(markup).not.toContain("Install Kimi here");
    expect(markup).toContain("npm install -g kimi-fixture");
  });

  it("promises Check again without a restart, except for a Node.js the Windows app may not see until it starts again", () => {
    const missing = npmEngine({ state: "unavailable", reason: "`kimi` CLI not found" }, false);
    const windows = render({ ...missing, install: { ...missing.install, platform: "win32" } });
    expect(windows).toContain("quit and reopen MausBot first");
    expect(windows).not.toContain("No app restart needed");
    const found = render({ ...missing, install: { ...missing.install, platform: "win32", server: { package: "kimi-fixture" } } });
    for (const markup of [found, render({ ...missing, install: { ...missing.install, platform: "linux" } })]) {
      expect(markup).toContain("No app restart needed");
      expect(markup).not.toContain("quit and reopen");
    }
  });

  it("says Claude's Windows install command runs in PowerShell, and nothing of it elsewhere", () => {
    const claude = (platform: "win32" | "linux"): InstanceInfo => ({
      ...instance({ state: "unavailable", reason: "`claude` CLI not found" }), instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
      install: { platform, command: { linux: "curl fixture | bash", win32: "irm fixture | iex" } },
    });
    expect(render(claude("win32"))).toContain("Run this in PowerShell.");
    expect(render(claude("linux"))).not.toContain("PowerShell");
  });

  it("offers the vendor's own build on a machine without Node.js, and drops the Node.js line", () => {
    const opencode = (server?: NonNullable<InstanceInfo["install"]>["server"]): InstanceInfo => ({
      ...instance({ state: "unavailable", reason: "`opencode` CLI not found" }),
      instanceId: "opencode",
      driverKind: "opencodeGo",
      displayName: "OpenCode",
      install: {
        command: { linux: "npm install -g opencode-ai", darwin: "npm install -g opencode-ai", win32: "npm install -g opencode-ai" },
        needsNode: true,
        ...(server ? { server } : {}),
      },
    });
    const standalone = render(opencode({ standalone: { version: "1.19.4", downloadBytes: 79_667_571 } }));
    expect(standalone).toContain("Install OpenCode here");
    expect(standalone).not.toContain("Requires Node.js");
    // No npm on the server, so no npm command to paste into a terminal.
    expect(standalone).not.toContain("npm install -g opencode-ai");
    // Decimal megabytes, as macOS and Windows show file sizes: 79,667,571 bytes is about 80 MB.
    expect(standalone).toContain("About 80 MB download");
    expect(render(opencode({ standalone: { version: "1.19.4", downloadBytes: 64_291_659 } }))).toContain("About 64 MB download");
    const withNpm = render(opencode({ standalone: { version: "1.19.4", downloadBytes: 79_667_571 }, package: "opencode-ai" }));
    expect(withNpm).toContain("Prefer a terminal?");
    expect(withNpm).toContain("npm install -g opencode-ai");
    const neither = render(opencode());
    expect(neither).not.toContain("Install OpenCode here");
    expect(neither).toContain("Requires Node.js");
  });

  it("finishes the app's own signed-out copy in the app, never in a terminal", () => {
    const appCopy = (snapshot: InstanceInfo["snapshot"]): InstanceInfo => ({
      ...instance(snapshot),
      instanceId: "opencodeGo",
      driverKind: "opencodeGo",
      displayName: "OpenCode",
      install: {
        command: { linux: "npm install -g opencode-ai", darwin: "npm install -g opencode-ai", win32: "npm install -g opencode-ai" },
        needsNode: true,
        docsUrl: "https://opencode.ai/docs/",
        server: { standalone: { version: "1.19.4", downloadBytes: 64_291_659 } },
        appCopy: true,
      },
    });
    const markup = render(appCopy({ state: "available", authenticated: false, version: "1.19.4" }));
    expect(markup).toContain("OpenCode is installed");
    expect(markup).toContain("free models");
    expect(markup).toContain("Open AI › Other services");
    expect(markup).toContain("Check again");
    for (const line of ["Terminal", "terminal", "one-line installer", "npm install", "Install and sign in on the computer", "Sign in to OpenCode"]) {
      expect(markup).not.toContain(line);
    }
    // A remote client's Settings has no keys, so it names the computer instead of offering the button.
    vi.stubGlobal("window", { ogb: { platform: "linux", remoteClient: { active: true } } });
    const remote = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: appCopy({ state: "available", authenticated: false, version: "1.19.4" }) })));
    expect(remote).toContain("on the computer running MausBot");
    expect(remote).not.toContain("Open AI › Other services");
    // Missing or broken, the app's copy is installed again from here.
    expect(render(appCopy({ state: "unavailable", reason: "`opencode` version check failed." }))).toContain("Install OpenCode here");
  });

  it("never offers an install when only sign-in is missing", () => {
    const markup = render(npmEngine({ state: "available", authenticated: false, version: "1.0.0" }));
    expect(markup).not.toContain("Install Kimi here");
    expect(markup).toContain("kimi login");
  });

  it("turns the update notice into a button when the server can update", () => {
    const update = { title: "Kimi update available", message: "Newer models need it.", command: "npm install -g kimi-fixture@latest" };
    vi.stubGlobal("window", { ogb: { platform: "linux" } });
    const withServer = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineUpdateNotice, { update, instance: npmEngine({ state: "available", authenticated: true }) })));
    expect(withServer).toContain("Update Kimi here");
    expect(withServer).toContain("Prefer a terminal?");
    const without = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineUpdateNotice, { update, instance: npmEngine({ state: "available", authenticated: true }, false) })));
    expect(without).not.toContain("Update Kimi here");
    expect(without).toContain("npm install -g kimi-fixture@latest");
  });
});

describe("server device-code sign-in", () => {
  it("offers the distinct ChatGPT plan connection without the legacy Codex command", () => {
    vi.stubGlobal("window", { ogb: { platform: "linux" } });
    const engine: InstanceInfo = {
      ...instance({ state: "available", authenticated: false, chatgptPlan: true }),
      instanceId: "chatgpt", displayName: "ChatGPT plan", driverKind: "codex",
      authentication: { method: "browser-pkce" }, install: { signInCommand: "codex login" },
    };
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine })));
    expect(markup).toContain("Continue with ChatGPT");
    expect(markup).toContain("separate from MausBot Cloud and from paying with an API key");
    expect(markup).not.toContain("codex login");
    expect(markup).not.toContain("Device-code login");
  });

  it("explains unavailable hosted plan auth without offering a broken login or install", () => {
    vi.stubGlobal("window", { ogb: { platform: "linux" } });
    const engine: InstanceInfo = {
      ...instance({ state: "unavailable", authenticated: false, chatgptPlan: true, authenticationUnavailableReason: "Hosted ChatGPT plan access requires approval." }),
      instanceId: "chatgpt", displayName: "ChatGPT plan", driverKind: "codex",
      authentication: { method: "browser-pkce" }, install: { command: { linux: "npm install -g @openai/codex" }, signInCommand: "codex login" },
    };
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine })));
    expect(markup).toContain("Hosted ChatGPT plan access requires approval.");
    expect(markup).not.toContain("Continue with ChatGPT");
    expect(markup).not.toContain("npm install");
    expect(markup).not.toContain("codex login");
  });

  it("uses the supported browser sign-in flow instead of asking a remote user to run a command", () => {
    vi.stubGlobal("window", { ogb: { platform: "linux" } });
    const engine: InstanceInfo = {
      ...instance({ state: "available", authenticated: false }),
      instanceId: "codex",
      driverKind: "codexAgent",
      displayName: "Codex",
      authentication: { method: "device-code" },
      install: { signInCommand: "codex login" },
    };
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine })));
    expect(markup).toContain("Connect ChatGPT");
    expect(markup).toContain("no terminal or password sharing");
    expect(markup).not.toContain("codex login");
  });

  it("does not ask to sign in when installing a CLI for local-model injection", () => {
    vi.stubGlobal("window", { ogb: { platform: "linux" } });
    const engine: InstanceInfo = {
      ...instance({ state: "available", authenticated: false }),
      authentication: { method: "device-code" },
      install: { command: { linux: "npm install -g @openai/codex" }, signInCommand: "codex login" },
    };
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine, intent: "inject" })));
    expect(markup).not.toContain("Connect ChatGPT");
    expect(markup).toContain("npm install");
  });
});

describe("API-key engine setup", () => {
  function keyEngine(driverKind: string, snapshot: InstanceInfo["snapshot"]): InstanceInfo {
    return { ...instance(snapshot), instanceId: driverKind, driverKind, displayName: "Grok (API)", access: "api", install: { docsUrl: "https://console.x.ai" } };
  }
  const render = (engine: InstanceInfo, ogb: Record<string, unknown> = { platform: "darwin" }) => {
    vi.stubGlobal("window", { ogb });
    return renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine })));
  };

  it("takes a missing key in place, in the same key row as Settings, not in a config file", () => {
    const html = render(keyEngine("grok", { state: "unavailable", reason: "No xAI API key — open Settings → API keys." }));
    expect(html).toContain("data-engine-setup-api-key");
    expect(html).toContain("Grok (API) needs an API key");
    expect(html).toContain("Paste it here. It saves and checks itself");
    expect(html).toContain('data-key-row="xai"');
    expect(html).not.toContain("Open AI › Other services");
    expect(html).not.toContain("config.json");
  });

  it("says so in the key row when the provider rejected the saved key", () => {
    const html = render(keyEngine("grok", { state: "available", authenticated: false, reason: "The provider rejected this key." }));
    expect(html).toContain("data-engine-setup-api-key");
    expect(html).toContain("Didn&#x27;t work: The provider rejected this key.");
    expect(render(keyEngine("grok", { state: "unavailable" }))).not.toContain("rejected");
  });

  it("still sends an engine with no key row of its own to Settings → API keys", () => {
    const html = render(keyEngine("openai-compat", { state: "unavailable" }));
    expect(html).toContain("Open AI › Other services");
    expect(html).not.toContain("data-key-row");
  });

  it("has no button on a remote client, whose settings hide the keys", () => {
    const html = render(keyEngine("openai-compat", { state: "unavailable" }), { platform: "darwin", remoteClient: { active: true } });
    expect(html).toContain("on the computer running MausBot");
    expect(html).not.toContain("Open AI › Other services");
  });

  it("leaves CLI engines on their install card", () => {
    expect(render(instance({ state: "unavailable", reason: "`kimi` CLI not found" }))).not.toContain("data-engine-setup-api-key");
  });
});

describe("Ollama setup", () => {
  it("says why Ollama can't answer instead of asking for an API key", () => {
    vi.stubGlobal("window", { ogb: { platform: "darwin" } });
    const reason = "Ollama isn't running at http://127.0.0.1:11434. Open the Ollama app or run `ollama serve`.";
    const ollama: InstanceInfo = {
      instanceId: "openaiCompat", driverKind: "openai-compat", displayName: "Ollama", access: "api", serverKind: "ollama",
      models: { default: "", options: [] }, snapshot: { state: "unavailable", reason },
      install: { docsUrl: "https://openrouter.ai/keys", settings: "connections", signInCommand: "Save an OpenAI-compatible API key." },
    };
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: ollama })));
    expect(markup).toContain("Ollama isn&#x27;t running at http://127.0.0.1:11434");
    expect(markup).not.toContain("API key");
  });

  it("says it in the app's own words when the engine names the problem, with the command to run", () => {
    vi.stubGlobal("window", { ogb: { platform: "darwin" } });
    const ollama: InstanceInfo = {
      instanceId: "openaiCompat", driverKind: "openai-compat", displayName: "Ollama", access: "api", serverKind: "ollama",
      models: { default: "", options: [] },
      snapshot: { state: "unavailable", reason: "Ollama has no models yet.", ollama: { state: "no-models", url: "http://127.0.0.1:11434" } },
    };
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: ollama })));
    expect(markup).toContain('data-ollama-state="no-models"');
    expect(markup).toContain("ollama pull llama3.2");
    expect(markup).toContain("Check again");
    expect(markup).not.toContain("Ollama has no models yet.");
  });
});
describe("a Team Cloud member's own Claude sign-in", () => {
  it("offers the member's own sign-in in the picker, though the server sends members no install details", () => {
    vi.stubGlobal("window", { ogb: { platform: "linux" } });
    const engine: InstanceInfo = {
      ...instance({ state: "available", authenticated: false }),
      instanceId: "claude", displayName: "Claude", driverKind: "claudeAgent",
      readOnly: true, ownSignIn: true, authentication: { method: "paste-code" },
    };
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine })));
    expect(markup).toContain("Sign in to Claude");
    expect(markup).not.toContain("not available on this machine");
  });

  it("still says an engine with nothing to install and no own sign-in isn't available", () => {
    vi.stubGlobal("window", { ogb: { platform: "linux" } });
    const engine: InstanceInfo = { ...instance({ state: "available", authenticated: false }), readOnly: true };
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine })));
    expect(markup).toContain("not available on this machine");
  });

  it("tells a pairing sign-in to open the displayed link, and keeps browser-opened copy for a local browser flow", () => {
    vi.stubGlobal("window", { ogb: { platform: "linux" } });
    const pairing: InstanceInfo = {
      ...instance({ state: "available", authenticated: false }),
      instanceId: "droid", driverKind: "droid", displayName: "Droid",
      authentication: { method: "browser-url" }, install: { signInCommand: "droid" },
    };
    const browser: InstanceInfo = {
      ...instance({ state: "available", authenticated: false }),
      instanceId: "vibe", driverKind: "mistral", displayName: "Mistral",
      authentication: { method: "browser" }, install: { signInCommand: "vibe" },
    };
    const pairingMarkup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: pairing })));
    const browserMarkup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: browser })));
    expect(pairingMarkup).toContain("Open the Droid pairing link to sign in");
    expect(pairingMarkup).not.toContain("browser that just opened");
    expect(browserMarkup).toContain("Sign in to Mistral in the browser that just opened");
    expect(browserMarkup).not.toContain("pairing link");
  });
});

describe("downloadLine", () => {
  it("formats decimal megabytes, clamps done bytes into [0, total], and ignores missing or non-positive totals", () => {
    expect(downloadLine(null)).toBeNull();
    expect(downloadLine({ phase: "checking" })).toBeNull();
    expect(downloadLine({ phase: "downloading", bytes: 10_000_000, total: null })).toBeNull();
    expect(downloadLine({ phase: "downloading", bytes: 10_000_000, total: 0 })).toBeNull();
    expect(downloadLine({ phase: "downloading", bytes: 10_000_000, total: -50 })).toBeNull();
    expect(downloadLine({ phase: "downloading", bytes: 30_000_000, total: 79_667_571 })).toBe("Downloading… 30 of 80 MB");
    expect(downloadLine({ phase: "downloading", bytes: -5_000_000, total: 79_667_571 })).toBe("Downloading… 0 of 80 MB");
    expect(downloadLine({ phase: "downloading", bytes: 120_000_000, total: 79_667_571 })).toBe("Downloading… 80 of 80 MB");
  });
});

describe("useInstallStep and ServerEngineInstall polling lifecycle", () => {
  const standaloneEngine = (): InstanceInfo => ({
    ...instance({ state: "unavailable", reason: "`opencode` CLI not found" }),
    instanceId: "opencode",
    driverKind: "opencodeGo",
    displayName: "OpenCode",
    install: {
      platform: "linux",
      server: { standalone: { version: "1.19.4", downloadBytes: 79_667_571 } },
    },
  });

  function createDomHost() {
    const host = document.createElement("div");
    document.body.append(host);
    const root: Root = createRoot(host);
    return {
      host,
      root,
      cleanup: () => {
        act(() => root.unmount());
        host.remove();
      },
    };
  }

  it("serializes GET /install polls without overlapping slow responses and aborts on unmount", async () => {
    vi.useFakeTimers();
    const polls: Array<{ resolve: (response: Response) => void; signal?: AbortSignal }> = [];
    vi.stubGlobal("fetch", vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
      polls.push({ resolve, signal: init?.signal ?? undefined });
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    })));

    const engine = standaloneEngine();
    function Probe({ installing }: { installing: boolean }) {
      const step = useInstallStep(engine, installing);
      return createElement("div", { "data-step": "" }, downloadLine(step) ?? step?.phase ?? "none");
    }

    const dom = createDomHost();
    try {
      await act(async () => dom.root.render(createElement(Probe, { installing: true })));
      expect(polls).toHaveLength(1);
      expect(polls[0]!.signal?.aborted).toBe(false);

      // Slow first poll: advancing several seconds must not overlap a second request.
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(polls).toHaveLength(1);

      await act(async () => {
        polls[0]!.resolve(new Response(JSON.stringify({ step: { phase: "downloading", bytes: 24_000_000, total: 79_667_571 } })));
      });
      expect(dom.host.querySelector("[data-step]")?.textContent).toBe("Downloading… 24 of 80 MB");

      // Next poll starts only 1s after the prior poll settled.
      await act(async () => { await vi.advanceTimersByTimeAsync(999); });
      expect(polls).toHaveLength(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(polls).toHaveLength(2);
      expect(polls[1]!.signal?.aborted).toBe(false);

      // Unmounting aborts the in-flight poll and schedules no further polls.
      await act(async () => dom.root.unmount());
      expect(polls[1]!.signal?.aborted).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(polls).toHaveLength(2);
    } finally {
      dom.host.remove();
    }
  });

  it("shows standalone download progress, surfaces a Try again button on failure, and skips post-unmount state updates", async () => {
    const engine = standaloneEngine();
    const ready: InstanceInfo = { ...engine, snapshot: { state: "available", authenticated: true } };
    const dispatch = vi.fn();
    const refreshModels = vi.fn().mockResolvedValue(undefined);
    const store = {
      state: initialState,
      dispatch,
      refreshInstances: vi.fn().mockResolvedValue(undefined),
      refreshModels,
    } as unknown as ReturnType<typeof useStore>;

    const postResolvers: Array<(response: Response) => void> = [];
    const getSignals: Array<AbortSignal | undefined> = [];
    vi.stubGlobal("fetch", vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Promise<Response>((resolve) => { postResolvers.push(resolve); });
      }
      getSignals.push(init?.signal ?? undefined);
      return Promise.resolve(new Response(JSON.stringify({
        step: { phase: "downloading", bytes: 40_000_000, total: 79_667_571 },
      })));
    }));

    const dom = createDomHost();
    const button = (label: string) => [...dom.host.querySelectorAll("button")].find((node) => node.textContent?.includes(label));
    try {
      await act(async () => dom.root.render(createElement(BotEditorStore, {
        value: store,
        children: createElement(EngineSetup, { instance: engine }),
      })));

      await act(async () => button("Install OpenCode here")!.click());
      await act(async () => {});
      expect(dom.host.textContent).toContain("Downloading… 40 of 80 MB");

      await act(async () => postResolvers[0]!(new Response(JSON.stringify({ error: "Download interrupted." }), { status: 500 })));
      expect([...dom.host.querySelectorAll('[role="alert"]')].map((node) => node.textContent)).toContain("Download interrupted.");
      expect(button("Try again")).toBeDefined();

      // Retry succeeds after a second POST; then verify unmount before settlement does not throw or leak polls.
      await act(async () => button("Try again")!.click());
      await act(async () => {});
      expect(postResolvers).toHaveLength(2);
      await act(async () => dom.root.unmount());
      expect(getSignals.at(-1)?.aborted).toBe(true);
      await act(async () => postResolvers[1]!(new Response(JSON.stringify({ instances: [ready] }))));
      expect(dispatch).toHaveBeenCalledWith({ type: "instances", instances: [ready] });
    } finally {
      dom.host.remove();
    }
  });
});

