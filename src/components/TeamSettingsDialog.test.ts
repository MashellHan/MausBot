// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLocale, setLocale, t } from "@/lib/i18n";
import type { Bot, InstanceInfo } from "@/state/store";

const fixture = vi.hoisted(() => ({
  dispatch: vi.fn(),
  persistBotUpdate: vi.fn(),
  saveAccess: vi.fn(),
  desktopApprovalBridge: vi.fn(() => undefined),
  teamName: null as string | null,
  teamPeople: null as { people: Array<{ email: string; name: string; role: string }> } | null,
  state: {
    bots: [] as Bot[],
    instances: [] as InstanceInfo[],
  },
}));

vi.mock("@/state/store-select", () => ({
  sameFields: () => false,
  useStoreDispatch: () => fixture.dispatch,
  useStoreSelector: (selector: (s: typeof fixture.state) => unknown) => selector(fixture.state),
}));

vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return {
    ...actual,
    persistBotUpdate: fixture.persistBotUpdate,
    desktopApprovalBridge: fixture.desktopApprovalBridge,
  };
});

vi.mock("./bot-access/access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./bot-access/access")>();
  return {
    ...actual,
    saveAccess: fixture.saveAccess,
  };
});

vi.mock("./bot-access/ShareBotButton", () => ({
  useTeamName: () => fixture.teamName,
}));

vi.mock("@/state/team-people", () => ({
  useTeamPeople: () => fixture.teamPeople,
}));

import { TeamSettingsDialog, TeamSettingsRows } from "./TeamSettingsDialog";

function makeInstance(overrides: Partial<InstanceInfo> = {}): InstanceInfo {
  return {
    instanceId: "claude-main",
    driverKind: "claudeAgent",
    displayName: "Claude",
    version: "1.0.0",
    available: true,
    models: {
      default: "claude-sonnet",
      options: [
        { id: "claude-sonnet", label: "Claude Sonnet", effortLevels: ["low", "medium", "high"] },
        { id: "claude-opus", label: "Claude Opus", effortLevels: ["medium", "high", "max"] },
      ],
    },
    ...overrides,
  } as InstanceInfo;
}

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: "bot-1",
    name: "Alpha",
    section: "Engineering",
    computer: "cloud",
    approvalMode: "ask",
    yourAccess: "edit",
    modelSelection: { instanceId: "claude-main", model: "claude-sonnet" },
    threads: [],
    ...overrides,
  } as Bot;
}

function setSelectValue(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  setter?.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("TeamSettingsDialog", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await loadLocale("en");
    setLocale("en");
    fixture.dispatch.mockReset();
    fixture.persistBotUpdate.mockReset();
    fixture.saveAccess.mockReset();
    fixture.desktopApprovalBridge.mockReset();
    fixture.teamName = "Acme";
    fixture.teamPeople = {
      people: [
        { email: "zoe@acme.test", name: "Zoe", role: "member" },
        { email: "ada@acme.test", name: "Ada", role: "member" },
        { email: "owner@acme.test", name: "Owner", role: "owner" },
        { email: "admin@acme.test", name: "Admin", role: "admin" },
      ],
    };
    fixture.state = {
      instances: [makeInstance()],
      bots: [
        makeBot({ id: "b1", name: "Alpha", approvalMode: "ask" }),
        makeBot({ id: "b2", name: "Beta", approvalMode: "edits" }),
        makeBot({ id: "b3", name: "Hidden", hidden: true }),
        makeBot({ id: "b4", name: "OtherTeam", section: "Design" }),
      ],
    };
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
  });

  async function renderDialog(team = "Engineering", onClose = vi.fn()) {
    await act(async () => {
      root.render(createElement(TeamSettingsDialog, { team, onClose }));
    });
    return onClose;
  }

  function dialogEl(): HTMLDivElement {
    return document.body.querySelector<HTMLDivElement>('[data-testid="team-settings-dialog"]')!;
  }

  function buttonByText(container: ParentNode, text: string): HTMLButtonElement {
    const found = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((btn) => btn.textContent?.includes(text));
    if (!found) throw new Error(`Button containing "${text}" not found`);
    return found;
  }

  it("renders TeamSettingsRows statuses with distinct tones and skip reasons", async () => {
    const rows = [
      { bot: makeBot({ id: "r1", name: "ApplyBot" }), status: "apply" as const, patch: { approvalMode: "edits" as const } },
      { bot: makeBot({ id: "r2", name: "AppliedBot" }), status: "applied" as const },
      { bot: makeBot({ id: "r3", name: "UnchangedBot" }), status: "unchanged" as const },
      { bot: makeBot({ id: "r4", name: "SkippedBot" }), status: "skipped" as const, reason: "Bot is busy" },
    ];
    await act(async () => {
      root.render(createElement(TeamSettingsRows, { rows }));
    });
    const list = host.querySelector('[data-testid="team-settings-rows"]')!;
    const items = [...list.querySelectorAll("li")];
    expect(items).toHaveLength(4);
    expect(items[0]!.textContent).toContain("ApplyBot");
    expect(items[0]!.textContent).toContain(t("teamSettings.row.willChange"));
    expect(items[1]!.textContent).toContain("AppliedBot");
    expect(items[1]!.textContent).toContain(t("teamSettings.row.applied"));
    expect(items[2]!.textContent).toContain("UnchangedBot");
    expect(items[2]!.textContent).toContain(t("teamSettings.row.unchanged"));
    expect(items[3]!.textContent).toContain("SkippedBot");
    expect(items[3]!.textContent).toContain("Bot is busy");
  });

  it("opens as a portal, focuses first button, restores opener focus, closes via button/backdrop/Escape, and falls back to General title", async () => {
    const opener = document.createElement("button");
    opener.textContent = "Open";
    document.body.appendChild(opener);
    opener.focus();

    fixture.teamName = null;
    const onClose = await renderDialog("");
    const dialog = dialogEl();
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.querySelector("#team-settings-title")?.textContent).toContain(t("teamSettings.general"));
    expect(document.activeElement).toBe(dialog.querySelector("button"));
    // Access tab is hidden when no teamName is available.
    expect([...dialog.querySelectorAll('[role="tab"]')]).toHaveLength(2);

    // Close button invokes onClose.
    await act(async () => {
      dialog.querySelector<HTMLButtonElement>(`button[aria-label="${t("teamSettings.close")}"]`)!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Clicking inside dialog does not close; clicking backdrop closes.
    const backdrop = dialog.parentElement!;
    await act(async () => {
      dialog.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => {
      backdrop.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);

    // Escape closes when consent modal is not open.
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(3);

    // Unmount restores focus to opener.
    await act(async () => {
      root.unmount();
    });
    expect(document.activeElement).toBe(opener);
    opener.remove();
    root = createRoot(host);
  });

  it("previews approval mode changes, gates local-computer auto mode behind consent modal, and renders summary with partial failures", async () => {
    const localBot = makeBot({ id: "b-local", name: "LocalBot", computer: "local", approvalMode: "ask" });
    const cloudBot = makeBot({ id: "b-cloud", name: "CloudBot", computer: "cloud", approvalMode: "ask" });
    const alreadyAuto = makeBot({ id: "b-auto", name: "AlreadyAuto", computer: "cloud", approvalMode: "auto" });
    fixture.state.bots = [localBot, cloudBot, alreadyAuto];

    fixture.persistBotUpdate
      .mockResolvedValueOnce({ ...localBot, approvalMode: "auto" })
      .mockRejectedValueOnce(new Error("Server refused"));

    const onClose = await renderDialog("Engineering");
    const dialog = dialogEl();

    // Initially apply button is disabled because no mode is picked.
    const applyBtn = () => buttonByText(dialog, "Apply to");
    expect(applyBtn().disabled).toBe(true);

    // Select "auto" radio option (third option in TEAM_APPROVAL_MODES: ask, edits, auto, full).
    const radios = [...dialog.querySelectorAll<HTMLInputElement>('input[type="radio"][name="team-approval"]')];
    expect(radios).toHaveLength(4);
    await act(async () => {
      radios[2]!.click();
    });

    // Preview shows 2 apply + 1 unchanged.
    const preview = dialog.querySelector('[data-testid="team-settings-rows"]')!;
    expect(preview.textContent).toContain("LocalBot");
    expect(preview.textContent).toContain("CloudBot");
    expect(preview.textContent).toContain("AlreadyAuto");
    expect(applyBtn().disabled).toBe(false);
    expect(applyBtn().textContent).toContain("2");

    // Clicking Apply opens LocalComputerAutoWarning instead of immediately persisting.
    await act(async () => {
      applyBtn().click();
    });
    expect(fixture.persistBotUpdate).not.toHaveBeenCalled();
    const consentDialog = document.body.querySelector<HTMLDivElement>('[aria-labelledby="local-auto-warning-title"]')!;
    expect(consentDialog).toBeTruthy();

    // Escape on the outer dialog while consent is open must NOT close TeamSettingsDialog.
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    // Cancelling consent keeps dialog in form mode without persisting.
    await act(async () => {
      buttonByText(consentDialog, t("common.cancel")).click();
    });
    expect(document.body.querySelector('[aria-labelledby="local-auto-warning-title"]')).toBeNull();
    expect(fixture.persistBotUpdate).not.toHaveBeenCalled();

    // Re-open consent and confirm -> runs sequential updates with acknowledgeLocalAuto for local bot.
    await act(async () => {
      applyBtn().click();
    });
    const reopenedConsent = document.body.querySelector<HTMLDivElement>('[aria-labelledby="local-auto-warning-title"]')!;
    await act(async () => {
      buttonByText(reopenedConsent, t("common.ok")).click();
    });

    expect(fixture.persistBotUpdate).toHaveBeenCalledTimes(2);
    expect(fixture.persistBotUpdate.mock.calls[0]![0]).toBe("b-local");
    expect(fixture.persistBotUpdate.mock.calls[0]![1]).toEqual({
      approvalMode: "auto",
      applyToAllThreads: true,
      acknowledgeLocalAuto: true,
    });
    expect(fixture.persistBotUpdate.mock.calls[1]![0]).toBe("b-cloud");
    expect(fixture.persistBotUpdate.mock.calls[1]![1]).toEqual({
      approvalMode: "auto",
      applyToAllThreads: true,
    });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "botPatched", bot: { ...localBot, approvalMode: "auto" } });

    // Summary screen lists 1 applied, 1 unchanged, 1 skipped (with error reason) and Done button calls onClose.
    const status = dialog.querySelector('[role="status"]')!;
    expect(status.textContent).toBe(t("teamSettings.summary", { applied: 1, unchanged: 1, skipped: 1 }));
    expect(dialog.querySelector('[data-testid="team-settings-rows"]')?.textContent).toContain("Server refused");

    await act(async () => {
      buttonByText(dialog, t("teamSettings.done")).click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("switches to Model tab, filters effort choices by selected model, skips busy bots, and applies model + effort patches", async () => {
    const readyBot = makeBot({
      id: "b-ready",
      name: "ReadyBot",
      modelSelection: { instanceId: "claude-main", model: "claude-sonnet", effort: "low" },
    });
    const busyBot = makeBot({
      id: "b-busy",
      name: "BusyBot",
      busy: true,
      modelSelection: { instanceId: "claude-main", model: "claude-sonnet" },
    });
    fixture.state.bots = [readyBot, busyBot];
    fixture.persistBotUpdate.mockResolvedValueOnce({
      ...readyBot,
      modelSelection: { instanceId: "claude-main", model: "claude-opus", effort: "max" },
    });

    await renderDialog("Engineering");
    const dialog = dialogEl();

    await act(async () => {
      buttonByText(dialog, t("teamSettings.tab.model")).click();
    });

    const modelSelect = dialog.querySelector<HTMLSelectElement>(`select[aria-label="${t("teamSettings.model")}"]`)!;
    const effortSelect = dialog.querySelector<HTMLSelectElement>(`select[aria-label="${t("teamSettings.effort")}"]`)!;

    // Pick Claude Opus and "max" effort (which only claude-opus offers).
    await act(async () => {
      setSelectValue(modelSelect, "claude-opus");
    });
    expect([...effortSelect.options].map((opt) => opt.value)).toContain("max");

    await act(async () => {
      setSelectValue(effortSelect, "max");
    });

    // BusyBot is skipped while ReadyBot will apply (singular button label).
    const preview = dialog.querySelector('[data-testid="team-settings-rows"]')!;
    expect(preview.textContent).toContain("ReadyBot");
    expect(preview.textContent).toContain(t("teamSettings.skip.busy"));
    const applyBtn = buttonByText(dialog, t("teamSettings.applyOne", { count: 1 }));
    expect(applyBtn.disabled).toBe(false);

    // Switching back to Claude Sonnet drops invalid "max" effort back to KEEP ("").
    await act(async () => {
      setSelectValue(modelSelect, "claude-sonnet");
    });
    expect(effortSelect.value).toBe("");

    // Pick engine default effort ("default" -> null) on claude-opus and apply.
    await act(async () => {
      setSelectValue(modelSelect, "claude-opus");
      setSelectValue(effortSelect, "default");
    });
    await act(async () => {
      buttonByText(dialog, t("teamSettings.applyOne", { count: 1 })).click();
    });

    expect(fixture.persistBotUpdate).toHaveBeenCalledTimes(1);
    expect(fixture.persistBotUpdate.mock.calls[0]![1]).toEqual({
      modelSelection: { instanceId: "claude-main", model: "claude-opus" },
      keepThreadModels: true,
    });
    expect(dialog.querySelector('[role="status"]')?.textContent).toBe(
      t("teamSettings.summary", { applied: 1, unchanged: 0, skipped: 1 }),
    );
  });

  it("configures Access tab (only non-admin members sorted by name), re-plans against latest bot state, and saves sharing via saveAccess", async () => {
    const shareable = makeBot({
      id: "b-share",
      name: "ShareBot",
      yourAccess: "edit",
      access: { everyone: "none", people: {} },
    });
    const readOnly = makeBot({
      id: "b-ro",
      name: "ReadOnlyBot",
      yourAccess: "chat",
      access: { everyone: "none", people: {} },
    });
    fixture.state.bots = [shareable, readOnly];

    const savedBot = {
      ...shareable,
      access: { everyone: "chat" as const, people: { "ada@acme.test": "chat" as const } },
    };
    fixture.saveAccess.mockResolvedValueOnce(savedBot);

    await renderDialog("Engineering");
    const dialog = dialogEl();

    await act(async () => {
      buttonByText(dialog, t("teamSettings.tab.access")).click();
    });

    const everyoneSelect = dialog.querySelector<HTMLSelectElement>(
      `select[aria-label="${t("teamSettings.everyone", { team: "Acme" })}"]`,
    )!;
    const personSelect = dialog.querySelector<HTMLSelectElement>(
      `select[aria-label="${t("teamSettings.person")}"]`,
    )!;
    const actionSelect = dialog.querySelector<HTMLSelectElement>(
      `select[aria-label="${t("teamSettings.personAction")}"]`,
    )!;

    // Only role === "member" entries appear, sorted alphabetically by name (Ada before Zoe).
    expect([...personSelect.options].map((opt) => opt.value)).toEqual(["", "ada@acme.test", "zoe@acme.test"]);
    expect(actionSelect.disabled).toBe(true);

    await act(async () => {
      setSelectValue(everyoneSelect, "chat");
      setSelectValue(personSelect, "ada@acme.test");
    });
    expect(actionSelect.disabled).toBe(false);

    // Preview shows ShareBot will change and ReadOnlyBot skipped.
    const preview = dialog.querySelector('[data-testid="team-settings-rows"]')!;
    expect(preview.textContent).toContain("ShareBot");
    expect(preview.textContent).toContain(t("teamSettings.skip.cantShare"));

    await act(async () => {
      buttonByText(dialog, t("teamSettings.applyOne", { count: 1 })).click();
    });

    expect(fixture.saveAccess).toHaveBeenCalledTimes(1);
    expect(fixture.saveAccess).toHaveBeenCalledWith("b-share", {
      everyone: "chat",
      people: { "ada@acme.test": "chat" },
    });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "botPatched", bot: savedBot });
    expect(dialog.querySelector('[role="status"]')?.textContent).toBe(
      t("teamSettings.summary", { applied: 1, unchanged: 0, skipped: 1 }),
    );
  });

  it("blocks closing and disables tabs while an apply run is in flight", async () => {
    const bot = makeBot({ id: "b-slow", name: "SlowBot", approvalMode: "ask" });
    fixture.state.bots = [bot];
    let resolveSave!: (saved: Bot) => void;
    fixture.persistBotUpdate.mockImplementationOnce(() => new Promise<Bot>((resolve) => {
      resolveSave = resolve;
    }));

    const onClose = await renderDialog("Engineering");
    const dialog = dialogEl();

    const radios = [...dialog.querySelectorAll<HTMLInputElement>('input[type="radio"][name="team-approval"]')];
    await act(async () => {
      radios[1]!.click(); // "edits"
    });
    await act(async () => {
      buttonByText(dialog, t("teamSettings.applyOne", { count: 1 })).click();
    });

    // While running, progress status is shown, close/Escape/backdrop are ignored, and tabs are disabled.
    expect(dialog.querySelector('[role="status"]')?.textContent).toBe(
      t("teamSettings.progress", { done: 0, count: 1 }),
    );
    expect(dialog.querySelector<HTMLButtonElement>(`button[aria-label="${t("teamSettings.close")}"]`)?.disabled).toBe(true);
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      dialog.parentElement!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      resolveSave({ ...bot, approvalMode: "edits" });
    });
    expect(dialog.querySelector('[role="status"]')?.textContent).toBe(
      t("teamSettings.summary", { applied: 1, unchanged: 0, skipped: 0 }),
    );
  });
});
