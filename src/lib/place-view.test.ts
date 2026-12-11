import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activeLocale, setLocale, t } from "@/lib/i18n";
import type { Action, Bot, ConfigStatus, InstanceInfo } from "@/state/store";
import {
  localComputerName,
  localPlaceLabel,
  openPlaceAction,
  panelCloudRefusal,
  placeBlocked,
  placeFacts,
  placeHasIssue,
  placeRowViewFor,
  placeTranslate,
  placeViewFor,
  serverKind,
  SIMPLE_PLACE_LABEL,
  worksOnSimpleLabel,
  type PlaceSeat,
} from "./place-view";

function makeCapabilities(over: {
  platform?: DesktopCapabilities["host"]["platform"];
  reasonCode?: DesktopCapabilities["localComputer"]["reasonCode"];
} = {}): DesktopCapabilities {
  return {
    host: { platform: over.platform ?? "darwin" },
    localComputer: {
      available: over.reasonCode === undefined,
      ...(over.reasonCode ? { reasonCode: over.reasonCode } : {}),
    },
  } as unknown as DesktopCapabilities;
}

function makeInstance(over: Partial<InstanceInfo> = {}): InstanceInfo {
  return {
    instanceId: "inst-1",
    driverKind: "claudeAgent",
    displayName: "Claude",
    capabilities: { computerMcp: true, browserMcp: true },
    models: { options: [{ id: "sonnet-4", label: "Claude Sonnet 4" }] },
    ...over,
  } as unknown as InstanceInfo;
}

function makeBot(over: Partial<Bot> = {}): Pick<Bot, "name" | "modelSelection" | "toolScope" | "cloudBackend"> {
  return {
    name: "Ada",
    modelSelection: { instanceId: "inst-1", model: "sonnet-4" },
    toolScope: undefined,
    cloudBackend: "box",
    ...over,
  };
}

function makeConfig(over: Partial<ConfigStatus> = {}): ConfigStatus {
  return {
    box: { configured: true, included: true },
    browserEngine: { kind: "engine" },
    features: { browser: true },
    ...over,
  } as unknown as ConfigStatus;
}

const adminSeat: PlaceSeat = { server: "mac", plan: false, role: "admin", mode: "advanced" };

describe("place-view", () => {
  beforeEach(() => {
    setLocale("en");
  });

  afterEach(() => {
    setLocale("en");
    vi.unstubAllGlobals();
  });

  describe("placeTranslate", () => {
    it("delegates to i18n t() using the active locale", () => {
      expect(placeTranslate("place.view.auto.short")).toBe(t("place.view.auto.short"));
      setLocale("zh-CN");
      expect(activeLocale()).toBe("zh");
      expect(placeTranslate("place.view.auto.short")).toBe(t("place.view.auto.short"));
    });
  });

  describe("panelCloudRefusal", () => {
    it("reads cloudLimit from error.body and maps hours_used / at_once / too_many_starts", () => {
      const hours = panelCloudRefusal(
        { status: 429, body: { cloudLimit: { reason: "hours_used", plan: "Pro", limit: 20, resetsAt: "2026-11-01T00:00:00Z" } } },
        "Hours used up",
        true,
      );
      expect(hours).toEqual({ state: "cc-no-hours", params: { plan: "Pro", hours: 20, month: "November" } });

      const trialHours = panelCloudRefusal(
        { status: 429, body: { cloudLimit: { error: { reason: "hours_used", trial: true, resetsAt: "2026-11-05T00:00:00Z" } } } },
        "Trial used",
        true,
      );
      expect(trialHours).toEqual({ state: "cc-no-hours", params: { trial: true } });

      const atOnce = panelCloudRefusal(
        { status: 429, body: { cloudLimit: { reason: "at_once", plan: "Starter", limit: 2 } } },
        "Too many at once",
        true,
      );
      expect(atOnce).toEqual({ state: "cc-at-once", params: { plan: "Starter", max: 2 } });

      const tooMany = panelCloudRefusal(
        { status: 429, body: { cloudLimit: { reason: "too_many_starts", window: "hour" } } },
        "Slow down",
        true,
      );
      expect(tooMany).toEqual({ state: "cc-unavailable", params: {} });
    });

    it("maps >=500 status to cc-unavailable, own-key messages to cc-provider, and unknown included failures to cc-no-start", () => {
      expect(panelCloudRefusal({ status: 503 }, "Gateway down", true)).toEqual({ state: "cc-unavailable", params: {} });
      expect(panelCloudRefusal(null, "Quota exceeded on provider...", false)).toEqual({
        state: "cc-provider",
        params: { words: "Quota exceeded on provider." },
      });
      expect(panelCloudRefusal({ status: 0 }, "Unexpected start error", true)).toEqual({
        state: "cc-no-start",
        params: {},
      });
    });
  });

  describe("serverKind", () => {
    it("prioritizes cloudHome, then remote-server, then host platform", () => {
      expect(serverKind({ cloudHome: true }, makeCapabilities({ reasonCode: "remote-server" }))).toBe("my-cloud");
      expect(serverKind({ cloudHome: false }, makeCapabilities({ reasonCode: "remote-server", platform: "darwin" }))).toBe("remote");
      expect(serverKind(null, makeCapabilities({ platform: "darwin" }))).toBe("mac");
      expect(serverKind(undefined, makeCapabilities({ platform: "win32" }))).toBe("pc");
      expect(serverKind(null, makeCapabilities({ platform: "linux" }))).toBe("linux");
    });
  });

  describe("placeFacts and placeViewFor", () => {
    it("derives boat, backend, engine model label, signedIn, toolScope, and browser flags", () => {
      const facts = placeFacts({
        bot: makeBot({ cloudBackend: "vps", toolScope: { deny: ["mcp:computer:*"] } }),
        place: "cloud",
        seat: adminSeat,
        config: makeConfig({ box: { configured: true, included: false } } as unknown as ConfigStatus),
        instances: [makeInstance()],
        computer: "on",
        teamComputer: "Shared Mac",
      });
      expect(facts).toEqual({
        place: "cloud",
        server: "mac",
        bot: "Ada",
        plan: false,
        boat: "own-key",
        backend: "vps",
        engine: {
          name: "Claude",
          model: "Claude Sonnet 4",
          computer: true,
          browser: true,
          signedIn: true,
        },
        toolsAllowComputer: false,
        browserOn: true,
        role: "admin",
        mode: "advanced",
        computer: "on",
        teamComputer: "Shared Mac",
      });

      const view = placeViewFor(facts);
      expect(view.state).toBe("cc-tools-off");
      expect(view.action?.id).toBe("open-tools");
      expect(placeHasIssue(view)).toBe(true);
      expect(placeBlocked(view)).toBe(false);
    });

    it("falls back when config or instance is missing and detects signed-out engines", () => {
      const signedOut = makeInstance({
        models: undefined,
        install: { kind: "claude" } as unknown as InstanceInfo["install"],
        snapshot: { state: "available", authenticated: false } as unknown as InstanceInfo["snapshot"],
      });
      const facts = placeFacts({
        bot: makeBot({ modelSelection: { instanceId: "inst-1", model: "gpt-x" } }),
        place: "cloud",
        seat: adminSeat,
        config: null,
        instances: [signedOut],
      });
      expect(facts.boat).toBe("none");
      expect(facts.browserOn).toBe(false);
      expect(facts.engine.model).toBe("gpt-x");
      expect(facts.engine.signedIn).toBe(false);
      expect(placeViewFor(facts).state).toBe("cc-sign-in");
    });
  });

  describe("placeRowViewFor, placeBlocked, and placeHasIssue", () => {
    it("maps cc-needs-key to cc-on-my-cloud when the desktop has a paid plan on a non-my-cloud server", () => {
      const row = { state: "cc-needs-key" as const, params: { bot: "Ada" }, source: "works-on" as const };
      const desktopWithPlan: PlaceSeat = { server: "mac", plan: true, role: "admin", mode: "simple" };
      const onMac = placeRowViewFor(row, desktopWithPlan);
      expect(onMac.state).toBe("cc-on-my-cloud");
      expect(onMac.action?.id).toBe("open-my-cloud");
      expect(placeBlocked(onMac)).toBe(true);
      expect(placeHasIssue(onMac)).toBe(true);

      const onMyCloud = placeRowViewFor(row, { ...desktopWithPlan, server: "my-cloud" });
      expect(onMyCloud.state).toBe("cc-needs-key");
      expect(onMyCloud.action?.id).toBe("add-boat-key");
      expect(placeBlocked(onMyCloud)).toBe(false);
      expect(placeHasIssue(onMyCloud)).toBe(true);
    });

    it("enforces role permissions and simple-mode pin labels", () => {
      const userSeat: PlaceSeat = { server: "mac", plan: false, role: "user", mode: "simple" };
      const denied = placeRowViewFor({ state: "cc-cannot", params: { bot: "Ada", model: "mini" }, source: "works-on" }, userSeat);
      expect(denied.action).toBeNull();
      expect(denied.line).toContain(t("place.askAdmin"));

      const pinned = placeRowViewFor(
        { state: "cc-no-start", params: { bot: "Ada" }, source: "pin" },
        { server: "mac", plan: false, role: "admin", mode: "simple" },
        "Auto",
      );
      expect(pinned.action).toEqual({ id: "clear-pin", label: t("place.action.usePlace", { place: "Auto" }) });
    });

    it("distinguishes blocked states from non-blocked issue and healthy states", () => {
      for (const state of ["cc-cannot", "cc-on-my-cloud", "browser-off", "browser-cannot", "vm-cannot", "local-unavailable"] as const) {
        const view = placeRowViewFor({ state, params: { bot: "Ada" }, source: "works-on" }, adminSeat);
        expect(placeBlocked(view), state).toBe(true);
        expect(placeHasIssue(view), state).toBe(true);
      }
      for (const state of ["cc-tools-off", "cc-sign-in", "cc-needs-key", "cc-unavailable"] as const) {
        const view = placeRowViewFor({ state, params: { bot: "Ada" }, source: "works-on" }, adminSeat);
        expect(placeBlocked(view), state).toBe(false);
        expect(placeHasIssue(view), state).toBe(true);
      }
      for (const state of ["auto", "cc-on", "cc-asleep", "cc-new", "browser", "local", "vm", "off", "vps"] as const) {
        const view = placeRowViewFor({ state, params: { bot: "Ada" }, source: "works-on" }, adminSeat);
        expect(placeBlocked(view), state).toBe(false);
        expect(placeHasIssue(view), state).toBe(false);
      }
    });
  });

  describe("openPlaceAction", () => {
    it("dispatches settings, computer panel, and pin clearing actions", () => {
      const setItem = vi.fn();
      vi.stubGlobal("window", { sessionStorage: { setItem }, ogb: {} });
      vi.stubGlobal("localStorage", { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() });
      const actions: Action[] = [];
      const dispatch = (action: Action) => actions.push(action);

      expect(openPlaceAction("choose-model", { botId: "b1" }, dispatch)).toBe(true);
      expect(openPlaceAction("open-tools", { botId: "b1" }, dispatch)).toBe(true);
      expect(openPlaceAction("change-routine", { botId: "b1" }, dispatch)).toBe(true);
      expect(openPlaceAction("sign-in", { botId: "b1" }, dispatch)).toBe(true);
      expect(openPlaceAction("manage-computers", { botId: "b1" }, dispatch)).toBe(true);
      expect(openPlaceAction("add-boat-key", { botId: "b1" }, dispatch)).toBe(true);
      expect(openPlaceAction("open-vm-settings", { botId: "b1" }, dispatch)).toBe(true);
      expect(setItem).toHaveBeenCalledWith("openmausbot.settings.section", "computer");
      expect(openPlaceAction("open-team-map", { botId: "b1" }, dispatch)).toBe(true);
      expect(openPlaceAction("watch", { botId: "b1" }, dispatch)).toBe(true);
      expect(openPlaceAction("open-computer-panel", { botId: "b1" }, dispatch)).toBe(true);
      expect(openPlaceAction("turn-on-browser", { botId: "b1" }, dispatch)).toBe(true);

      expect(openPlaceAction("clear-pin", { botId: "b1" }, dispatch)).toBe(false);
      expect(openPlaceAction("clear-pin", { botId: "b1", threadId: "t1" }, dispatch)).toBe(true);
      expect(actions).toContainEqual({ type: "updateTask", botId: "b1", threadId: "t1", patch: { surface: null } });
      expect(actions).toContainEqual({ type: "showTeamMap" });
      expect(actions).toContainEqual({ type: "toggleAppSettings", open: true, section: "engines" });
      expect(actions).toContainEqual({ type: "toggleAppSettings", open: true, section: "connections" });
      expect(actions).toContainEqual({ type: "toggleComputer", open: true });
      expect(openPlaceAction("try-again", { botId: "b1" }, dispatch)).toBe(false);
    });

    it("routes see-plan and open-my-cloud through desktop bridges when local, or falls back to settings", async () => {
      const openDashboard = vi.fn(async () => {});
      const connectHome = vi.fn(async () => {});
      const manage = vi.fn(async () => {});
      const dispatch = vi.fn();

      vi.stubGlobal("window", { ogb: { cloudAccount: { openDashboard, connectHome }, cloudPlan: { manage } } });
      expect(openPlaceAction("see-plan", { botId: "b1" }, dispatch)).toBe(true);
      expect(openDashboard).toHaveBeenCalledTimes(1);
      expect(openPlaceAction("open-my-cloud", { botId: "b1" }, dispatch)).toBe(true);
      expect(connectHome).toHaveBeenCalledTimes(1);
      expect(dispatch).not.toHaveBeenCalled();

      vi.stubGlobal("window", { ogb: { remoteClient: { active: true }, cloudAccount: { openDashboard, connectHome }, cloudPlan: { manage } } });
      expect(openPlaceAction("see-plan", { botId: "b1" }, dispatch)).toBe(true);
      expect(manage).toHaveBeenCalledTimes(1);
      expect(openPlaceAction("open-my-cloud", { botId: "b1" }, dispatch)).toBe(true);
      expect(dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "cloudAccount" });

      dispatch.mockReset();
      vi.stubGlobal("window", { ogb: {} });
      expect(openPlaceAction("see-plan", { botId: "b1" }, dispatch)).toBe(true);
      expect(dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "cloudAccount" });
    });
  });

  describe("worksOnSimpleLabel", () => {
    it("formats local per platform and maps all simple place keys", () => {
      expect(worksOnSimpleLabel("local", "darwin", "MacMini-2")).toBe("MacMini-2");
      expect(worksOnSimpleLabel("local", "darwin", "  ")).toBe(t("computer.simple.dest.thisMac"));
      expect(worksOnSimpleLabel("local", "darwin")).toBe(t("computer.simple.dest.thisMac"));
      expect(worksOnSimpleLabel("local", "win32")).toBe(t("computer.simple.dest.thisPc"));
      expect(worksOnSimpleLabel("local", "linux")).toBe(t("computer.simple.dest.thisPc"));
      expect(worksOnSimpleLabel(undefined, "darwin")).toBe(t("vm.dest.auto"));
      for (const [place, key] of Object.entries(SIMPLE_PLACE_LABEL)) {
        expect(worksOnSimpleLabel(place as Bot["computer"], "darwin")).toBe(t(key));
      }
    });
  });

  describe("localComputerName & localPlaceLabel", () => {
    it("prefers computerName over hostLabel and falls back cleanly", () => {
      expect(localComputerName({ computerName: "MacMini-2", hostLabel: "host.local" })).toBe("MacMini-2");
      expect(localComputerName({ computerName: "  ", hostLabel: "MengxiongHans-MacBook-Pro" })).toBe("MengxiongHans-MacBook-Pro");
      expect(localComputerName({ computerName: "", hostLabel: "" })).toBeUndefined();
      expect(localPlaceLabel("MacMini-2")).toBe("MacMini-2");
      expect(localPlaceLabel("")).toBe(t("place.local"));
    });

    it("names the local computer in place.view.local.line when available", () => {
      const named = placeViewFor(placeFacts({
        bot: makeBot(),
        place: "local",
        seat: adminSeat,
        config: makeConfig({ computerName: "MacMini-2" }),
        instances: [makeInstance()],
      }));
      expect(named.line).toBe("Ada can use your files and apps on MacMini-2.");

      const fallback = placeViewFor(placeFacts({
        bot: makeBot(),
        place: "local",
        seat: adminSeat,
        config: makeConfig(),
        instances: [makeInstance()],
      }));
      expect(fallback.line).toBe("Ada can use your files and apps here.");
    });
  });
});
