// Side-effect-free regression tests for configurable per-site & no-login browser routing,
// runtime enforcement on both MCP boundaries (including post-redirect protection),
// app_settings registration, config persistence, and main / new / start_thread / coordinate_bots consistency.
import { describe, expect, it, vi } from "vitest";

import {
  browserRoutingConfigSchema,
  browserRoutingPatchSchema,
  browserRoutingPromptSection,
  describeBrowserRouting,
  matchBrowserRoutingRule,
  normalizeBrowserRouting,
  parseBrowserRoutingPattern,
  resolveBrowserTarget,
  type BrowserRoutingConfig,
} from "./browser-routing.ts";
import {
  builtInBrowserRoutingRefusal,
  builtInCallRequestedUrl,
  enforceBuiltInPostNavigationRouting,
  extractLocalComputerCallUrl,
  localComputerRoutingRefusal,
} from "./browser-routing-guard.ts";
import { localComputerCallQuery } from "./local-computer-guidance.ts";
import { createOwnThreads } from "./host/own-threads.ts";
import { configEntries } from "./app-settings/registry-config.ts";
import { display, type RegistryDeps, type SettingEntry, type WritableEntry, type WritableSpec } from "./app-settings/registry.ts";
import { resolveSurface, surfacePrompt } from "./surface.ts";
import type { AppConfig } from "./config.ts";
import type { BotRecord, TaskRecord } from "./store.ts";

const SYNTHETIC_ROUTING: BrowserRoutingConfig = {
  noLogin: "built-in",
  rules: [
    { match: "video.example", target: "built-in" },
    { match: "social.example", target: "built-in" },
    { match: "qa.example", target: "built-in" },
    { match: "*.contoso-work.example", target: "local" },
    { match: "corp-portal.example", target: "local" },
  ],
};

describe("browserRouting schema and pattern validation", () => {
  it("accepts exact host, host:port, domain suffix, *.domain wildcard, and loopback preview patterns", () => {
    for (const valid of [
      "example.com",
      "sub.example.com",
      "*.corp.example",
      "example.com:8443",
      "localhost",
      "localhost:3000",
      "127.0.0.1",
      "127.0.0.1:28641",
      "[::1]",
      "[::1]:8080",
    ]) {
      expect(parseBrowserRoutingPattern(valid), valid).not.toBeNull();
      expect(browserRoutingConfigSchema.safeParse({ rules: [{ match: valid, target: "built-in" }] }).success, valid).toBe(true);
    }
  });

  it("rejects malformed patterns, URLs with paths/credentials, invalid targets, and overly long rule lists", () => {
    for (const invalid of [
      "",
      "   ",
      "https://example.com",
      "example.com/path",
      "user:pass@example.com",
      "*.localhost",
      "*.127.0.0.1",
      "*.*.example.com",
      "example.com:99999",
      "example.com:0",
      "singlelabel",
      "bad host.example",
    ]) {
      expect(parseBrowserRoutingPattern(invalid), invalid).toBeNull();
      expect(browserRoutingConfigSchema.safeParse({ rules: [{ match: invalid, target: "local" }] }).success, invalid).toBe(false);
    }
    expect(browserRoutingConfigSchema.safeParse({ noLogin: "invalid" }).success).toBe(false);
    expect(browserRoutingConfigSchema.safeParse({ rules: [{ match: "example.com", target: "cloud" }] }).success).toBe(false);
    expect(browserRoutingConfigSchema.safeParse({
      rules: Array.from({ length: 101 }, (_, i) => ({ match: `site-${i}.example`, target: "built-in" as const })),
    }).success).toBe(false);
  });

  it("tolerates malformed stored entries during read normalization without breaking valid rules", () => {
    expect(normalizeBrowserRouting({
      noLogin: "built-in",
      rules: [
        { match: "https://bad.example/path", target: "built-in" },
        { match: "valid.example", target: "local" },
        { match: "bad-target.example", target: "vm" },
      ],
    })).toEqual({
      noLogin: "built-in",
      rules: [{ match: "valid.example", target: "local" }],
    });
    expect(normalizeBrowserRouting({ noLogin: "default", rules: [] })).toBeUndefined();
    expect(browserRoutingPatchSchema.safeParse(null).success).toBe(true);
  });
});

describe("Deliverable D.1 — synthetic public/social domain rules enforce built-in browser on both boundaries", () => {
  it("routes configured public sites (bare and www subdomains) to built-in, refuses local launch_app, allows agent_browser_open", () => {
    for (const url of [
      "https://video.example/clip/12345",
      "https://www.video.example/clip/67890",
      "https://www.social.example/explore/abc",
      "https://qa.example/question/42",
    ]) {
      const decision = resolveBrowserTarget({
        url,
        routing: SYNTHETIC_ROUTING,
        mounted: { computer: "local", browser: true },
        browserEnabled: true,
        localAvailable: true,
      });
      expect(decision, url).toMatchObject({ allowed: true, target: "built-in", reason: "site-rule" });

      // Local computer MCP gate refuses launching Edge/Chrome with this URL.
      const frame = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "launch_app", arguments: { name: "Microsoft Edge", urls: [url] } },
      };
      const query = localComputerCallQuery(frame);
      const localRefusal = localComputerRoutingRefusal({
        targetUrl: query.targetUrl,
        site: query.site,
        routing: SYNTHETIC_ROUTING,
        browserEnabled: true,
        browserMounted: true,
      });
      expect(localRefusal, url).toMatch(/refused/i);
      expect(localRefusal, url).toContain("agent_browser_open");

      // Built-in browser MCP allows opening this URL.
      const builtInRefusal = builtInBrowserRoutingRefusal({
        url,
        routing: SYNTHETIC_ROUTING,
        localMounted: true,
      });
      expect(builtInRefusal, url).toBeNull();
    }
  });

  it("preserves non-browser desktop capabilities on computer: local bots (native apps, files, screenshots)", () => {
    const nativeAppQuery = localComputerCallQuery({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "launch_app", arguments: { name: "Keynote" } },
    });
    expect(localComputerRoutingRefusal({
      targetUrl: nativeAppQuery.targetUrl,
      site: nativeAppQuery.site,
      routing: SYNTHETIC_ROUTING,
      browserEnabled: true,
      browserMounted: true,
    })).toBeNull();

    const fileQuery = localComputerCallQuery({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "read_file", arguments: { path: "/tmp/notes.md" } },
    });
    expect(localComputerRoutingRefusal({
      targetUrl: fileQuery.targetUrl,
      site: fileQuery.site,
      routing: SYNTHETIC_ROUTING,
      browserEnabled: true,
      browserMounted: true,
    })).toBeNull();
  });
});

describe("Deliverable D.2 — corporate/work domain rules enforce local browser including HTTP redirect protection", () => {
  it("routes *.contoso-work.example and corp-portal.example to local, refuses built-in open/navigate, allows local computer", () => {
    for (const url of [
      "https://portal.contoso-work.example/dashboard",
      "https://corp-portal.example/en-us",
      "https://intranet.corp-portal.example/docs",
    ]) {
      const decision = resolveBrowserTarget({
        url,
        routing: SYNTHETIC_ROUTING,
        mounted: { computer: "local", browser: true },
        browserEnabled: true,
        localAvailable: true,
      });
      expect(decision, url).toMatchObject({ allowed: true, target: "local", reason: "site-rule" });

      // Built-in browser MCP refuses open/navigate before dispatch.
      expect(builtInCallRequestedUrl({ name: "agent_browser_open", arguments: { url } })).toBe(url);
      const builtInRefusal = builtInBrowserRoutingRefusal({
        url,
        routing: SYNTHETIC_ROUTING,
        localMounted: true,
      });
      expect(builtInRefusal, url).toMatch(/local browser/i);

      // Local computer MCP allows this site.
      const localRefusal = localComputerRoutingRefusal({
        targetUrl: extractLocalComputerCallUrl({ params: { name: "launch_app", arguments: { urls: [url] } } }),
        routing: SYNTHETIC_ROUTING,
        browserEnabled: true,
        browserMounted: true,
      });
      expect(localRefusal, url).toBeNull();
    }
  });

  it("blocks an HTTP redirect from a public URL onto a local-routed domain and resets the built-in tab to about:blank", async () => {
    const resetToBlank = vi.fn(async () => {});
    const params = { name: "agent_browser_open", arguments: { url: "https://shortlink.public.example/go" } };
    // Pre-check allows the public shortlink URL.
    expect(builtInBrowserRoutingRefusal({
      url: builtInCallRequestedUrl(params)!,
      routing: SYNTHETIC_ROUTING,
      localMounted: true,
    })).toBeNull();

    // Post-navigation result shows the browser followed an HTTP redirect onto a corporate local-routed host.
    const rawResult = {
      content: [
        { type: "text", text: "Opened https://sso.contoso-work.example/login in t1." },
      ],
    };
    const guarded = await enforceBuiltInPostNavigationRouting({
      params,
      result: rawResult,
      routing: SYNTHETIC_ROUTING,
      localMounted: true,
      resetToBlank,
    }) as { isError?: boolean; content: Array<{ text: string }> };

    expect(resetToBlank).toHaveBeenCalledTimes(1);
    expect(guarded.isError).toBe(true);
    expect(guarded.content[0]!.text).toMatch(/redirected to https:\/\/sso\.contoso-work\.example\/login/i);
    expect(guarded.content[0]!.text).toMatch(/local browser/i);
  });

  it("blocks agent_browser_click / agent_browser_press navigation onto a local-routed domain and resets tab to about:blank", async () => {
    const resetToBlank = vi.fn(async () => undefined);
    const clickResult = {
      content: [
        { type: "text", text: "Clicked e12." },
        { type: "text", text: "Page changed: navigated to https://portal.contoso-work.example/home" },
      ],
    };
    const guardedClick = await enforceBuiltInPostNavigationRouting({
      params: { name: "agent_browser_click", arguments: { ref: "e12" } },
      result: clickResult,
      routing: SYNTHETIC_ROUTING,
      localMounted: true,
      resetToBlank,
    }) as { isError?: boolean; content: Array<{ text: string }> };

    expect(resetToBlank).toHaveBeenCalledTimes(1);
    expect(guardedClick.isError).toBe(true);
    expect(guardedClick.content[0]!.text).toMatch(/portal\.contoso-work\.example\/home/i);
    expect(guardedClick.content[0]!.text).toMatch(/local browser/i);

    const resetPress = vi.fn(async () => undefined);
    const guardedPress = await enforceBuiltInPostNavigationRouting({
      params: { name: "agent_browser_press", arguments: { key: "Enter" } },
      result: { content: [{ type: "text", text: "Pressed Enter." }] },
      routing: SYNTHETIC_ROUTING,
      localMounted: true,
      currentPageUrl: async () => "https://sso.contoso-work.example/callback",
      resetToBlank: resetPress,
    }) as { isError?: boolean; content: Array<{ text: string }> };

    expect(resetPress).toHaveBeenCalledTimes(1);
    expect(guardedPress.isError).toBe(true);
    expect(guardedPress.content[0]!.text).toMatch(/sso\.contoso-work\.example\/callback/i);
  });
});

describe("Deliverable D.3 — no-login / public & local loopback preview pages never silently fall back to local", () => {
  it("routes http://127.0.0.1:28641/, http://localhost:3000/, and explicit requiresLogin:false public pages to built-in and refuses local when built-in is busy/unavailable", () => {
    const routing: BrowserRoutingConfig = { noLogin: "built-in" };
    for (const url of ["http://127.0.0.1:28641/", "http://localhost:3000/preview"]) {
      const ok = resolveBrowserTarget({
        url,
        routing,
        mounted: { computer: "local", browser: true },
        browserEnabled: true,
        localAvailable: true,
      });
      expect(ok, url).toMatchObject({ allowed: true, target: "built-in", reason: "no-login-rule" });

      // Built-in busy must refuse instead of silently falling back to local.
      const busy = resolveBrowserTarget({
        url,
        routing,
        mounted: { computer: "local", browser: true },
        browserEnabled: true,
        localAvailable: true,
        builtInBusy: true,
      });
      expect(busy, url).toMatchObject({ allowed: false, target: "built-in", reason: "no-login-rule" });
      if (!busy.allowed) expect(busy.message).toMatch(/busy/i);

      // Local computer gate refuses loopback previews even when built-in is busy or unmounted.
      const query = localComputerCallQuery({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "launch_app", arguments: { name: "Chrome", urls: [url] } },
      });
      const localBlockedBusy = localComputerRoutingRefusal({
        targetUrl: query.targetUrl,
        site: query.site,
        routing,
        browserEnabled: true,
        browserMounted: true,
        builtInBusy: true,
      });
      expect(localBlockedBusy, url).toMatch(/refused/i);
      expect(localBlockedBusy, url).toMatch(/busy/i);
    }

    // Public pages explicitly marked requiresLogin: false route to built-in and refuse silent fallback when busy.
    const publicUrl = "https://docs.public.example/guide";
    expect(resolveBrowserTarget({
      url: publicUrl,
      routing,
      requiresLogin: false,
      mounted: { computer: "local", browser: true },
      browserEnabled: true,
      localAvailable: true,
    })).toMatchObject({ allowed: true, target: "built-in", reason: "no-login-rule" });
    const publicBusy = resolveBrowserTarget({
      url: publicUrl,
      routing,
      requiresLogin: false,
      mounted: { computer: "local", browser: true },
      browserEnabled: true,
      localAvailable: true,
      builtInBusy: true,
    });
    expect(publicBusy).toMatchObject({ allowed: false, target: "built-in", reason: "no-login-rule" });
    expect(localComputerRoutingRefusal({
      targetUrl: publicUrl,
      site: "docs.public.example",
      routing,
      requiresLogin: false,
      browserEnabled: true,
      browserMounted: true,
      builtInBusy: true,
    })).toMatch(/busy/i);

    // Unlisted remote sites without requiresLogin: false (e.g. bank or signed-in work portal) are NOT falsely rejected by noLogin: "built-in".
    for (const remoteUrl of ["https://bank.example/accounts", "https://work-portal.example/inbox"]) {
      const host = new URL(remoteUrl).hostname;
      expect(resolveBrowserTarget({
        url: remoteUrl,
        routing,
        mounted: { computer: "local", browser: true },
        browserEnabled: true,
        localAvailable: true,
      }), remoteUrl).toMatchObject({ allowed: true, target: "default", reason: "default" });
      expect(localComputerRoutingRefusal({
        targetUrl: `https://${host}`,
        site: host,
        routing,
        browserEnabled: true,
        browserMounted: true,
      }), remoteUrl).toBeNull();
    }
  });
});

describe("Deliverable D.4 — deterministic conflict precedence", () => {
  it("applies strict precedence: hard Off boundary > explicit override > exact host:port > exact host > longer suffix > shorter suffix > noLogin", () => {
    const routing: BrowserRoutingConfig = {
      noLogin: "built-in",
      rules: [
        { match: "corp.example", target: "local" },
        { match: "*.docs.corp.example", target: "built-in" },
        { match: "internal.docs.corp.example", target: "local" },
        { match: "internal.docs.corp.example:8443", target: "built-in" },
        { match: "127.0.0.1", target: "local" },
        { match: "127.0.0.1:28641", target: "built-in" },
      ],
    };

    // Exact host:port beats exact host.
    expect(matchBrowserRoutingRule("https://internal.docs.corp.example:8443/app", routing)).toEqual({
      match: "internal.docs.corp.example:8443",
      target: "built-in",
    });
    expect(matchBrowserRoutingRule("http://127.0.0.1:28641/preview", routing)).toEqual({
      match: "127.0.0.1:28641",
      target: "built-in",
    });
    // Exact host beats wildcard suffix.
    expect(matchBrowserRoutingRule("https://internal.docs.corp.example/app", routing)).toEqual({
      match: "internal.docs.corp.example",
      target: "local",
    });
    // Longer wildcard suffix beats shorter domain suffix.
    expect(matchBrowserRoutingRule("https://api.docs.corp.example/v1", routing)).toEqual({
      match: "*.docs.corp.example",
      target: "built-in",
    });
    // Explicit site rule beats noLogin.
    expect(resolveBrowserTarget({
      url: "https://hr.corp.example/home",
      routing,
      mounted: { computer: "local", browser: true },
      browserEnabled: true,
      localAvailable: true,
    })).toMatchObject({ allowed: true, target: "local", reason: "site-rule" });

    // Explicit user/turn override beats site rule (within mounted capabilities).
    expect(resolveBrowserTarget({
      url: "https://hr.corp.example/home",
      routing,
      explicitOverride: "built-in",
      mounted: { computer: "local", browser: true },
      browserEnabled: true,
      localAvailable: true,
    })).toMatchObject({ allowed: true, target: "built-in", reason: "explicit-override" });

    // Hard Off boundary beats explicit override and site rules.
    expect(resolveBrowserTarget({
      url: "https://hr.corp.example/home",
      routing,
      explicitOverride: "local",
      computerOff: true,
      mounted: { computer: "local", browser: true },
      browserEnabled: true,
      localAvailable: true,
    })).toMatchObject({ allowed: false, target: null, reason: "boundary-off" });
  });
});

describe("Deliverable D.5 — backward compatibility when browserRouting is absent or empty", () => {
  it("preserves default behavior and refuses nothing on either MCP boundary when unconfigured", () => {
    for (const empty of [undefined, {}, { noLogin: "default" as const, rules: [] }]) {
      expect(browserRoutingPromptSection(empty)).toBe("");
      expect(resolveBrowserTarget({
        url: "https://video.example/clip/1",
        routing: empty,
        mounted: { computer: "local", browser: true },
        browserEnabled: true,
        localAvailable: true,
      })).toMatchObject({ allowed: true, target: "default", reason: "default" });
      expect(builtInBrowserRoutingRefusal({
        url: "https://corp-portal.example",
        routing: empty,
        localMounted: true,
      })).toBeNull();
      expect(localComputerRoutingRefusal({
        targetUrl: "https://video.example",
        site: "video.example",
        routing: empty,
        browserEnabled: true,
        browserMounted: true,
      })).toBeNull();
    }
  });
});

describe("Deliverable D.6 — Work environment Off and unavailable target boundaries", () => {
  it("blocks everything when Works on is Off, and refuses instead of silent cross-fallback when target surface is disabled or unmounted", () => {
    // bot.computer === "off"
    expect(resolveBrowserTarget({
      url: "https://video.example",
      routing: SYNTHETIC_ROUTING,
      computerOff: true,
      mounted: { computer: null, browser: false },
    })).toMatchObject({ allowed: false, reason: "boundary-off" });

    // bot.browser === false or global browser off -> built-in rule refuses rather than silently using local.
    const browserOff = resolveBrowserTarget({
      url: "https://video.example/clip/1",
      routing: SYNTHETIC_ROUTING,
      mounted: { computer: "local", browser: false },
      browserEnabled: false,
      localAvailable: true,
    });
    expect(browserOff).toMatchObject({ allowed: false, target: "built-in", reason: "site-rule" });
    if (!browserOff.allowed) expect(browserOff.message).toMatch(/turned off/i);

    const localGateWhenBrowserOff = localComputerRoutingRefusal({
      targetUrl: "https://video.example",
      routing: SYNTHETIC_ROUTING,
      browserEnabled: false,
      browserMounted: false,
    });
    expect(localGateWhenBrowserOff).toMatch(/refused/i);
    expect(localGateWhenBrowserOff).toMatch(/turned off/i);

    // Local computer unmounted/unavailable -> local rule refuses rather than silently using built-in.
    const localOff = resolveBrowserTarget({
      url: "https://portal.contoso-work.example",
      routing: SYNTHETIC_ROUTING,
      mounted: { computer: null, browser: true },
      browserEnabled: true,
      localAvailable: false,
    });
    expect(localOff).toMatchObject({ allowed: false, target: "local", reason: "site-rule" });
    if (!localOff.allowed) expect(localOff.message).toMatch(/not mounted or available/i);

    const builtInGateWhenLocalOff = builtInBrowserRoutingRefusal({
      url: "https://portal.contoso-work.example",
      routing: SYNTHETIC_ROUTING,
      localMounted: false,
      localAvailable: false,
    });
    expect(builtInGateWhenLocalOff).toMatch(/not mounted or available/i);
  });
});

describe("Deliverable D.7 — Main / New / start_thread / coordinate_bots thread consistency", () => {
  function makeOwnThreadsHarness(bots: BotRecord[], tasks: Map<string, TaskRecord>, canInheritSurface?: (bot: BotRecord, surface: "cloud" | "vm" | "local" | "browser") => boolean) {
    const byId = new Map(bots.map((bot) => [bot.id, bot]));
    return createOwnThreads({
      store: {
        bot: (id) => byId.get(id) ?? null,
        taskByThread: (_botId, threadId) => tasks.get(threadId),
        projectBotForTask: (botId) => byId.get(botId) ?? null,
      },
      registry: {
        instances: () => [],
        cliTarget: () => ({ driverKind: "codex" }),
      },
      node: () => undefined,
      current: () => undefined,
      proposalRefusal: () => null,
      givesWay: () => null,
      modelName: (selection) => selection.model,
      hint: () => ({ why: "", connect: "" }),
      sourceLevel: () => "ask",
      mayRaise: () => true,
      bridged: () => false,
      ...(canInheritSurface ? { canInheritSurface: (bot, surface) => canInheritSurface(bot, surface) } : {}),
    });
  }

  it("inherits explicit user surface pin on same-bot start_thread when permitted, never carries an auto pin, and respects bot Off/browser guards", () => {
    const localBot = {
      id: "bot-local",
      name: "LocalBot",
      computer: "local",
      browser: true,
      modelSelection: { instanceId: "codex", model: "gpt-5" },
    } as BotRecord;
    const offBot = {
      id: "bot-off",
      name: "OffBot",
      computer: "off",
      browser: true,
      modelSelection: { instanceId: "codex", model: "gpt-5" },
    } as BotRecord;
    const noBrowserBot = {
      id: "bot-no-browser",
      name: "NoBrowserBot",
      computer: "local",
      browser: false,
      modelSelection: { instanceId: "codex", model: "gpt-5" },
    } as BotRecord;

    const tasks = new Map<string, TaskRecord>([
      ["t-user-browser", { threadId: "t-user-browser", title: "Pinned", createdAt: 1, surface: "browser", surfaceSource: "user" } as TaskRecord],
      ["t-auto-local", { threadId: "t-auto-local", title: "Auto", createdAt: 1, surface: "local", surfaceSource: "auto" } as TaskRecord],
      ["t-user-local", { threadId: "t-user-local", title: "PinnedLocal", createdAt: 1, surface: "local", surfaceSource: "user" } as TaskRecord],
    ]);

    const own = makeOwnThreadsHarness([localBot, offBot, noBrowserBot], tasks);

    // Explicit user pin inherits cleanly for same-bot start_thread.
    expect(own.inherited("bot-local", "t-user-browser")).toMatchObject({ surface: "browser", surfaceSource: "user" });
    // Auto pin is NOT carried as an explicit user pin.
    expect(own.inherited("bot-local", "t-auto-local").surface).toBeUndefined();
    expect(own.inherited("bot-local", "t-auto-local").surfaceSource).toBeUndefined();
    // Works on: Off never inherits any pin.
    expect(own.inherited("bot-off", "t-user-local").surface).toBeUndefined();
    // bot.browser === false never inherits a browser pin.
    expect(own.inherited("bot-no-browser", "t-user-browser").surface).toBeUndefined();

    // Host permission guard (e.g., full-access-only engine below full) can block inheriting local.
    const guardedOwn = makeOwnThreadsHarness([localBot], tasks, (_bot, surface) => surface !== "local");
    expect(guardedOwn.inherited("bot-local", "t-user-local").surface).toBeUndefined();
    expect(guardedOwn.inherited("bot-local", "t-user-browser")).toMatchObject({ surface: "browser", surfaceSource: "user" });
  });

  it("never escalates local-computer capability across coordinate_bots delegation and applies browserRouting consistently across thread types", () => {
    // Receiving bot configured as browser-only or Off resolves its own surface without inheriting caller's local pin.
    const browserOnlyPlan = resolveSurface({ destination: "browser", browserOn: true, botOpened: true });
    expect(browserOnlyPlan).toMatchObject({ computer: "off", browser: true, pinned: null, botOpened: true });

    const offPlan = resolveSurface({ destination: "off", browserOn: true, botOpened: true });
    expect(offPlan).toMatchObject({ computer: "off", browser: false, pinned: null, botOpened: true });

    // Both parent (local + browser) and delegated child (browser-only) enforce the same browserRouting rules.
    const parentPrompt = surfacePrompt({ computer: "local", browser: true }, { browserRouting: SYNTHETIC_ROUTING });
    const childPrompt = surfacePrompt({ computer: null, browser: true }, { browserRouting: SYNTHETIC_ROUTING, botOpened: true });
    expect(parentPrompt).toContain("Configured browser routing rules apply before the general default:");
    expect(childPrompt).toContain("Configured browser routing rules apply before the general default:");

    // On the delegated browser-only child, a local-routed corporate URL is refused (never opened in built-in browser).
    expect(builtInBrowserRoutingRefusal({
      url: "https://portal.contoso-work.example/secret",
      routing: SYNTHETIC_ROUTING,
      localMounted: false,
      localAvailable: false,
    })).toMatch(/not mounted or available/i);
  });
});

describe("app_settings desktops.browserRouting registration", () => {
  it("reads, validates, describes, patches, and clears browserRouting through desktops.browserRouting", async () => {
    let currentCfg = {} as AppConfig;
    const saveConfig = vi.fn(async (patch: Record<string, unknown>) => {
      currentCfg = { ...currentCfg, ...(patch as Partial<AppConfig>) };
      return null;
    });
    const deps: Pick<RegistryDeps, "cfg" | "saveConfig" | "bots" | "call" | "read" | "paused"> = {
      cfg: () => currentCfg,
      saveConfig,
      bots: () => [],
      call: vi.fn(async () => null),
      read: vi.fn(async () => null),
      paused: () => [],
    };
    const writable = (spec: WritableSpec): SettingEntry => ({
      ...spec,
      tier: spec.tier ?? "safe",
      read: spec.read ?? (() => display((spec.current as () => unknown)())),
      current: spec.current as WritableEntry["current"],
      write: spec.write as WritableEntry["write"],
      ...(spec.describe ? { describe: spec.describe as WritableEntry["describe"] } : {}),
    });
    const entry = configEntries(deps, writable).find((item) => item.id === "desktops.browserRouting") as WritableEntry;
    expect(entry).toBeDefined();
    expect(entry.where).toBe("browser");
    expect(entry.current(undefined)).toBeNull();
    expect(entry.read()).toBe(describeBrowserRouting(undefined));

    const parsed = entry.value.safeParse(SYNTHETIC_ROUTING);
    expect(parsed.success).toBe(true);
    expect(entry.describe?.(SYNTHETIC_ROUTING)).toEqual({
      change: expect.stringContaining("noLogin built-in"),
    });
    await entry.write(SYNTHETIC_ROUTING);
    expect(saveConfig).toHaveBeenLastCalledWith({ browserRouting: SYNTHETIC_ROUTING });
    expect(entry.current(undefined)).toEqual(SYNTHETIC_ROUTING);

    expect(entry.describe?.(null)).toEqual({ change: "Restore default browser routing" });
    await entry.write(null);
    expect(saveConfig).toHaveBeenLastCalledWith({ browserRouting: null });
  });
});
