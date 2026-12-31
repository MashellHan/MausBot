// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";
import { t } from "@/lib/i18n";
import { ModelSettingsPanel } from "./ModelSettingsPanel";

type Props = ComponentProps<typeof ModelSettingsPanel>;
type Option = InstanceInfo["models"]["options"][number];

function makeInstance(
  instanceId: string,
  driverKind: string,
  displayName: string,
  options: Option[],
  extra: Partial<InstanceInfo> = {},
): InstanceInfo {
  return {
    instanceId,
    driverKind,
    displayName,
    access: "subscription",
    snapshot: { state: "available", version: "1.0.0", authenticated: true },
    models: { default: options[0]?.id ?? "", options },
    ...extra,
  };
}

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: "bot-1",
    threadId: "thread-1",
    name: "Maus",
    title: "Maus",
    description: "",
    notifications: true,
    color: "blue",
    busy: false,
    modelSelection: { instanceId: "inst-a", model: "claude-sonnet" },
    ...overrides,
  } as Bot;
}

let host: HTMLDivElement;
let root: Root;

function makeProps(overrides: Partial<Props> = {}): Props {
  return {
    bot: makeBot(),
    instances: [],
    disabled: false,
    summary: "Model summary",
    reasoningWhileBusy: false,
    onPick: vi.fn(),
    children: createElement("input", { "data-testid": "reasoning-input", type: "text", defaultValue: "medium" }),
    ...overrides,
  };
}

async function renderPanel(props: Props): Promise<void> {
  await act(async () => { root.render(createElement(ModelSettingsPanel, props)); });
}

async function selectValue(select: HTMLSelectElement | null, value: string): Promise<void> {
  expect(select).not.toBeNull();
  await act(async () => {
    select!.value = value;
    select!.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function click(el: Element | null): Promise<void> {
  expect(el).not.toBeNull();
  await act(async () => { el!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
}

function selectByLabel(labelKey: Parameters<typeof t>[0]): HTMLSelectElement | null {
  return host.querySelector<HTMLSelectElement>(`select[aria-label="${t(labelKey)}"]`);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.unstubAllGlobals();
});

describe("ModelSettingsPanel", () => {
  it("groups by connectionGroup, prefers higher routeLabelRank, and disambiguates duplicate labels", async () => {
    const instA = makeInstance("inst-a", "antigravityAgent", "Antigravity", [
      { id: "m-1", label: "Model One", providerRoute: { id: "r1", label: "Antigravity", provenance: "configured", connectionGroup: "grp-shared" } },
    ], { snapshot: { state: "available", authenticated: true, account: { email: "a@example.com" } } });
    const instB = makeInstance("inst-b", "claudeAgent", "Claude", [
      { id: "m-2", label: "Model Two", providerRoute: { id: "r2", label: "Anthropic Direct", provenance: "configured", connectionGroup: "grp-shared" } },
    ], { snapshot: { state: "available", authenticated: true, account: { email: "b@example.com" } } });
    // Two distinct groups with identical route label & identical connection email -> numbered suffixes.
    const dup1 = makeInstance("inst-c1", "codex", "Codex", [
      { id: "m-3", label: "GPT-5", providerRoute: { id: "r3", label: "SharedLabel", provenance: "configured", connectionGroup: "grp-1" } },
    ], { snapshot: { state: "available", authenticated: true, account: { email: "same@example.com" } } });
    const dup2 = makeInstance("inst-c2", "codex", "Codex", [
      { id: "m-4", label: "GPT-5", providerRoute: { id: "r4", label: "SharedLabel", provenance: "configured", connectionGroup: "grp-2" } },
    ], { snapshot: { state: "available", authenticated: true, account: { email: "same@example.com" } } });

    await renderPanel(makeProps({
      bot: makeBot({ modelSelection: { instanceId: "inst-a", model: "m-1" } }),
      instances: [instA, instB, dup1, dup2],
    }));

    const sourceSelect = selectByLabel("model.source")!;
    const sourceTexts = [...sourceSelect.options].map((o) => o.textContent);
    expect(sourceTexts).toEqual([
      "Anthropic Direct",
      "SharedLabel · same@example.com · 1",
      "SharedLabel · same@example.com · 2",
    ]);
  });

  it("handles disabled/protocolUnsupported options, unsaved sourceAttention, agent type switching, and onPick", async () => {
    const instSaved = makeInstance("inst-a", "claudeAgent", "Claude", [
      { id: "claude-sonnet", label: "Claude Sonnet" },
    ]);
    const instCliMissing = makeInstance("inst-cli", "codex", "Codex", [
      { id: "codex-1", label: "Codex One", providerRoute: { id: "r-cli", label: "Team Gateway", provenance: "configured", connectionGroup: "grp-multi" } },
    ], { snapshot: { state: "unavailable", missing: true } });
    const instSignIn1 = makeInstance("inst-sign-1", "geminiAgent", "Gemini", [
      { id: "gem-1", label: "Gemini Pro", providerRoute: { id: "r-g1", label: "Team Gateway", provenance: "configured", connectionGroup: "grp-multi" } },
      { id: "gem-custom", label: "Local Custom", custom: true, providerRoute: { id: "r-g1", label: "Team Gateway", provenance: "configured", connectionGroup: "grp-multi" } },
    ], { snapshot: { state: "available", authenticated: false, account: { email: "g@example.com" } } });
    const instSignIn2 = makeInstance("inst-sign-2", "geminiAgent", "Gemini", [
      { id: "gem-2", label: "Gemini Flash", protocolUnsupported: true, providerRoute: { id: "r-g2", label: "Team Gateway", provenance: "configured", connectionGroup: "grp-multi" } },
      { id: "gem-ok", label: "Gemini Ultra", providerRoute: { id: "r-g2", label: "Team Gateway", provenance: "configured", connectionGroup: "grp-multi" } },
    ], { snapshot: { state: "available", authenticated: true, account: { email: "g@example.com" } } });
    const onPick = vi.fn();

    await renderPanel(makeProps({
      bot: makeBot({ modelSelection: { instanceId: "inst-a", model: "claude-sonnet" } }),
      instances: [instSaved, instCliMissing, instSignIn1, instSignIn2],
      attention: "Saved attention",
      onPick,
    }));
    expect(host.textContent).toContain("Saved attention");

    // Switch provider group -> enters unsaved preview and selects first source (needsCli).
    await selectValue(selectByLabel("model.source"), "grp-multi");
    expect(host.textContent).toContain(t("model.setupRequired"));
    expect(host.querySelector<HTMLFieldSetElement>("fieldset")?.disabled).toBe(true);
    expect(host.querySelector("[data-current-model-settings]")?.textContent).toContain("Claude Sonnet");

    // Switch agent type to signed-out geminiAgent: non-custom option disabled, custom option enabled.
    const typeSelect = selectByLabel("model.type")!;
    const typeTexts = [...typeSelect.options].map((o) => o.textContent);
    expect(typeTexts).toEqual(["Codex", "Gemini · g@example.com · 1", "Gemini · g@example.com · 2"]);
    await selectValue(typeSelect, JSON.stringify(["geminiAgent", "inst-sign-1"]));
    expect(host.textContent).toContain(t("model.simple.signInForOwn", { name: "Gemini" }));

    const modelSelect1 = selectByLabel("model.choose")!;
    expect(modelSelect1.options[1]?.disabled).toBe(true);
    expect(modelSelect1.options[2]?.disabled).toBe(false);
    await selectValue(modelSelect1, JSON.stringify(["inst-sign-1", "gem-1"]));
    expect(onPick).not.toHaveBeenCalled();

    // Switch to second Gemini account: protocolUnsupported option is disabled and labeled unavailable; valid option fires onPick.
    await selectValue(typeSelect, JSON.stringify(["geminiAgent", "inst-sign-2"]));
    const modelSelect2 = selectByLabel("model.choose")!;
    const unsupportedOpt = [...modelSelect2.options].find((o) => o.textContent?.includes("Gemini Flash"));
    expect(unsupportedOpt?.disabled).toBe(true);
    expect(unsupportedOpt?.textContent).toContain(t("model.simple.unavailable"));
    await selectValue(modelSelect2, JSON.stringify(["inst-sign-2", "gem-ok"]));
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(instSignIn2, "gem-ok");

    // Changing bot.threadId resets unsaved preview back to saved selection.
    await renderPanel(makeProps({
      bot: makeBot({ threadId: "thread-2", modelSelection: { instanceId: "inst-a", model: "claude-sonnet" } }),
      instances: [instSaved, instCliMissing, instSignIn1, instSignIn2],
      attention: "Saved attention",
      onPick,
    }));
    expect(host.querySelector("[data-current-model-settings]")).toBeNull();
    expect(host.querySelector<HTMLFieldSetElement>("fieldset")?.disabled).toBe(false);
  });

  it("enforces fieldset disabled rules for policy and busy states, renders busyReason, and triggers onManage", async () => {
    const instSaved = makeInstance("inst-a", "claudeAgent", "Claude", [{ id: "claude-sonnet", label: "Claude Sonnet" }]);
    const instPolicy = makeInstance("inst-a", "claudeAgent", "Claude", [{ id: "claude-sonnet", label: "Claude Sonnet" }], {
      policy: { organizationName: "Acme Corp", reason: "Managed" },
    });
    const onManage = vi.fn();

    // Busy + reasoningWhileBusy=false -> fieldset disabled, busyReason shown without next-turn suffix.
    await renderPanel(makeProps({
      bot: makeBot({ busy: true }),
      instances: [instSaved],
      busyReason: "Turn running",
      reasoningWhileBusy: false,
      onManage,
    }));
    expect(host.querySelector<HTMLFieldSetElement>("fieldset")?.disabled).toBe(true);
    const reasonEl = host.querySelector("[data-model-busy-reason]");
    expect(reasonEl?.textContent).toBe("Turn running");
    expect(selectByLabel("model.source")?.getAttribute("aria-describedby")).toBe(reasonEl?.id);
    expect(selectByLabel("model.choose")?.getAttribute("aria-describedby")).toBe(reasonEl?.id);

    const manageBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(t("model.simple.manage"))) ?? null;
    await click(manageBtn);
    expect(onManage).toHaveBeenCalledTimes(1);

    // Busy + reasoningWhileBusy=true -> fieldset stays enabled and next-turn hint is appended.
    await renderPanel(makeProps({
      bot: makeBot({ busy: true }),
      instances: [instSaved],
      busyReason: "Turn running",
      reasoningWhileBusy: true,
    }));
    expect(host.querySelector<HTMLFieldSetElement>("fieldset")?.disabled).toBe(false);
    expect(host.querySelector("[data-model-busy-reason]")?.textContent).toBe(`Turn running · ${t("model.reasoningNextTurn")}`);
    expect([...host.querySelectorAll("button")].find((b) => b.textContent?.includes(t("model.simple.manage")))).toBeUndefined();

    // Policy on active instance always disables fieldset even when not busy.
    await renderPanel(makeProps({
      bot: makeBot({ busy: false }),
      instances: [instPolicy],
      reasoningWhileBusy: true,
    }));
    expect(host.querySelector<HTMLFieldSetElement>("fieldset")?.disabled).toBe(true);
  });

  it("exposes a lightweight Refresh models action for the previewed or active engine and disables it while disabled/refreshing", async () => {
    const instA = makeInstance("inst-a", "claudeAgent", "Claude", [{ id: "claude-sonnet", label: "Claude Sonnet" }]);
    const instB = makeInstance("inst-b", "opencodeGo", "OpenCode", [
      { id: "oc-1", label: "OC 1", providerRoute: { id: "r-oc", label: "OpenCode", provenance: "configured", connectionGroup: "grp-oc" } },
    ]);
    const onRefreshModels = vi.fn();

    await renderPanel(makeProps({
      bot: makeBot({ modelSelection: { instanceId: "inst-a", model: "claude-sonnet" } }),
      instances: [instA, instB],
      onRefreshModels,
    }));
    const refreshBtn = host.querySelector<HTMLButtonElement>("[data-model-settings-refresh]")!;
    expect(refreshBtn).not.toBeNull();
    expect(refreshBtn.disabled).toBe(false);
    expect(refreshBtn.textContent).toContain(t("model.refreshTitle"));

    await click(refreshBtn);
    expect(onRefreshModels).toHaveBeenCalledTimes(1);
    expect(onRefreshModels).toHaveBeenCalledWith(instA);

    // Switching previewed provider targets that previewed instance.
    await selectValue(selectByLabel("model.source"), "grp-oc");
    await click(host.querySelector<HTMLButtonElement>("[data-model-settings-refresh]"));
    expect(onRefreshModels).toHaveBeenLastCalledWith(instB);

    // Disabled while locked/busy or actively refreshing.
    await renderPanel(makeProps({
      bot: makeBot({ busy: true, modelSelection: { instanceId: "inst-a", model: "claude-sonnet" } }),
      instances: [instA],
      disabled: true,
      onRefreshModels,
    }));
    expect(host.querySelector<HTMLButtonElement>("[data-model-settings-refresh]")?.disabled).toBe(true);

    await renderPanel(makeProps({
      bot: makeBot({ modelSelection: { instanceId: "inst-a", model: "claude-sonnet" } }),
      instances: [instA],
      refreshing: true,
      onRefreshModels,
    }));
    expect(host.querySelector<HTMLButtonElement>("[data-model-settings-refresh]")?.disabled).toBe(true);

    // Still offers refresh when all ready instances temporarily have 0 models.
    const emptyReady = makeInstance("opencode-empty", "opencodeGo", "OpenCode", []);
    await renderPanel(makeProps({
      bot: makeBot({ modelSelection: { instanceId: "missing", model: "none" } }),
      instances: [emptyReady],
      onRefreshModels,
    }));
    await click(host.querySelector<HTMLButtonElement>("[data-model-settings-refresh]"));
    expect(onRefreshModels).toHaveBeenLastCalledWith(emptyReady);
  });

  it("hides Refresh models when previewed or active engine is readOnly, trialCredit, or not ready even if another ready engine exists", async () => {
    const readyOther = makeInstance("inst-ready", "opencodeGo", "OpenCode", [
      { id: "oc-1", label: "OC 1", providerRoute: { id: "r-oc", label: "OpenCode", provenance: "configured", connectionGroup: "grp-oc" } },
    ]);
    const readOnlyInst = makeInstance("inst-ro", "claudeAgent", "ReadOnly Claude", [
      { id: "ro-1", label: "RO 1", providerRoute: { id: "r-ro", label: "ReadOnly", provenance: "configured", connectionGroup: "grp-ro" } },
    ], { readOnly: true });
    const trialInst = makeInstance("inst-trial", "claudeAgent", "Trial Claude", [
      { id: "tr-1", label: "TR 1", providerRoute: { id: "r-tr", label: "Trial", provenance: "configured", connectionGroup: "grp-tr" } },
    ], { trialCredit: "active" });
    const unreadyInst = makeInstance("inst-unready", "codex", "Signed-out Codex", [
      { id: "ur-1", label: "UR 1", providerRoute: { id: "r-ur", label: "Signed-out", provenance: "configured", connectionGroup: "grp-ur" } },
    ], { snapshot: { state: "available", version: "1.0.0", authenticated: false } });
    const onRefreshModels = vi.fn();

    // Active is readOnly/trialCredit/unready (and previewInstance matches it) -> hides button instead of falling back to readyOther.
    for (const [instance, model] of [[readOnlyInst, "ro-1"], [trialInst, "tr-1"], [unreadyInst, "ur-1"]] as const) {
      await renderPanel(makeProps({
        bot: makeBot({ modelSelection: { instanceId: instance.instanceId, model } }),
        instances: [instance, readyOther],
        onRefreshModels,
      }));
      expect(host.querySelector("[data-model-settings-refresh]")).toBeNull();
    }

    // Active has 0 models (no previewInstance) and is readOnly/trialCredit/unready -> hides button instead of falling back to readyOther.
    const emptyReadOnly = makeInstance("empty-ro", "claudeAgent", "Empty RO", [], { readOnly: true });
    const emptyTrial = makeInstance("empty-trial", "claudeAgent", "Empty Trial", [], { trialCredit: "active" });
    const emptyUnready = makeInstance("empty-unready", "codex", "Empty Unready", [], { snapshot: { state: "unavailable", authenticated: false } });
    for (const instance of [emptyReadOnly, emptyTrial, emptyUnready]) {
      await renderPanel(makeProps({
        bot: makeBot({ modelSelection: { instanceId: instance.instanceId, model: "missing" } }),
        instances: [instance, readyOther],
        onRefreshModels,
      }));
      expect(host.querySelector("[data-model-settings-refresh]")).toBeNull();
    }

    // Active is ready, then user previews readOnly, trialCredit, or unready provider -> hides button; previewing ready provider shows it.
    await renderPanel(makeProps({
      bot: makeBot({ modelSelection: { instanceId: "inst-ready", model: "oc-1" } }),
      instances: [readyOther, readOnlyInst, trialInst, unreadyInst],
      onRefreshModels,
    }));
    expect(host.querySelector("[data-model-settings-refresh]")).not.toBeNull();

    for (const groupKey of ["grp-ro", "grp-tr", "grp-ur"]) {
      await selectValue(selectByLabel("model.source"), groupKey);
      expect(host.querySelector("[data-model-settings-refresh]")).toBeNull();
    }
    await selectValue(selectByLabel("model.source"), "grp-oc");
    expect(host.querySelector("[data-model-settings-refresh]")).not.toBeNull();
  });

  it("falls back only to an eligible refreshable engine when neither previewInstance nor active is set", async () => {
    const readOnlyEmpty = makeInstance("ro-empty", "opencodeGo", "RO", [], { readOnly: true });
    const trialEmpty = makeInstance("trial-empty", "opencodeGo", "Trial", [], { trialCredit: "active" });
    const unreadyEmpty = makeInstance("unready-empty", "opencodeGo", "Unready", [], { snapshot: { state: "available", authenticated: false } });
    const eligibleEmpty = makeInstance("eligible-empty", "opencodeGo", "Eligible OpenCode", []);
    const onRefreshModels = vi.fn();

    await renderPanel(makeProps({
      bot: makeBot({ modelSelection: { instanceId: "missing", model: "none" } }),
      instances: [readOnlyEmpty, trialEmpty, unreadyEmpty],
      onRefreshModels,
    }));
    expect(host.querySelector("[data-model-settings-refresh]")).toBeNull();

    await renderPanel(makeProps({
      bot: makeBot({ modelSelection: { instanceId: "missing", model: "none" } }),
      instances: [readOnlyEmpty, trialEmpty, unreadyEmpty, eligibleEmpty],
      onRefreshModels,
    }));
    await click(host.querySelector<HTMLButtonElement>("[data-model-settings-refresh]"));
    expect(onRefreshModels).toHaveBeenCalledExactlyOnceWith(eligibleEmpty);
  });

  it("displays an inline role=alert error when explicit Refresh models fails and clears it on target change or retry", async () => {
    const instA = makeInstance("inst-a", "opencodeGo", "OpenCode", [
      { id: "oc-1", label: "OC 1", providerRoute: { id: "r-a", label: "OpenCode", provenance: "configured", connectionGroup: "grp-a" } },
    ]);
    const instB = makeInstance("inst-b", "codex", "Codex", [
      { id: "cx-1", label: "CX 1", providerRoute: { id: "r-b", label: "Codex", provenance: "configured", connectionGroup: "grp-b" } },
    ]);
    const onRefreshModels = vi.fn()
      .mockRejectedValueOnce(new Error("Upstream catalog unavailable"))
      .mockResolvedValueOnce(undefined);

    await renderPanel(makeProps({
      bot: makeBot({ modelSelection: { instanceId: "inst-a", model: "oc-1" } }),
      instances: [instA, instB],
      onRefreshModels,
    }));

    await click(host.querySelector<HTMLButtonElement>("[data-model-settings-refresh]"));
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("Upstream catalog unavailable");

    // Switching preview target clears stale error.
    await selectValue(selectByLabel("model.source"), "grp-b");
    expect(host.querySelector('[role="alert"]')).toBeNull();

    // Switching back and succeeding leaves no error.
    await selectValue(selectByLabel("model.source"), "grp-a");
    await click(host.querySelector<HTMLButtonElement>("[data-model-settings-refresh]"));
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});
