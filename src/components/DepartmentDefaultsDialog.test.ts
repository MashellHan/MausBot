// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DepartmentMetaSnapshot } from "../../shared/departments";
import { setLocale, t } from "@/lib/i18n";
import { initialState, type Action, type AppState, type InstanceInfo } from "@/state/store";
import { StoreSourceContext, type StoreSource } from "@/state/store-context";
import { pickOption } from "@/testing/select";

const saveDefaultsMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/department-api", async (original) => ({
  ...(await original<typeof import("@/lib/department-api")>()),
  saveDepartmentDefaults: saveDefaultsMock,
}));

import { DepartmentDefaultsDialog } from "./DepartmentDefaultsDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let dispatchMock: ReturnType<typeof vi.fn<(action: Action) => void>>;

const EMPTY_META: DepartmentMetaSnapshot = { members: {}, coordination: { enabled: false, mode: "all" } };

function makeInstance(overrides: Partial<InstanceInfo> & { instanceId: string }): InstanceInfo {
  return {
    driverKind: "codex",
    displayName: overrides.instanceId,
    snapshot: { state: "available", authenticated: true },
    models: { default: "m1", options: [{ id: "m1", label: "Model 1" }] },
    ...overrides,
  };
}

const CODEX = makeInstance({
  instanceId: "codex",
  displayName: "Codex",
  models: { default: "gpt-5.4", options: [{ id: "gpt-5.4", label: "GPT-5.4" }, { id: "gpt-5.4-mini", label: "GPT-5.4 Mini" }] },
});

function makeSource(stateOverrides: Partial<AppState> = {}): StoreSource {
  const state: AppState = { ...initialState, ...stateOverrides };
  return {
    getState: () => state,
    subscribe: () => () => {},
    dispatch: dispatchMock,
    flushBotPatches: vi.fn(async () => null),
    refreshInstances: vi.fn(async () => {}),
    refreshModels: vi.fn(async () => {}),
  };
}

async function mountDialog(
  stateOverrides: Partial<AppState> = {},
  { section = "Engineering", onClose = vi.fn<() => void>(), fresh = false }: { section?: string; onClose?: () => void; fresh?: boolean } = {},
) {
  const source = makeSource(stateOverrides);
  await act(async () => {
    if (fresh) root.render(null);
    root.render(
      createElement(
        StoreSourceContext.Provider,
        { value: source },
        createElement(DepartmentDefaultsDialog, { section, onClose }),
      ),
    );
  });
  return { onClose };
}

const dialog = () => document.querySelector<HTMLElement>("[data-department-defaults-dialog]")!;
const selects = () => [...dialog().querySelectorAll<HTMLSelectElement>("select[data-select-native]")];
const approvalSelect = () => selects()[0]!;
const modelSelect = () => selects()[1];
const soulInput = () => dialog().querySelector<HTMLTextAreaElement>("textarea")!;
const saveButton = () => dialog().querySelector<HTMLButtonElement>("[data-department-defaults-save]")!;
const closeButton = () => dialog().querySelector<HTMLButtonElement>(`button[aria-label="${t("common.close")}"]`)!;
const cancelButton = () => [...dialog().querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent === t("common.cancel"))!;

function setTextarea(field: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  setter.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  setLocale("en");
  saveDefaultsMock.mockReset();
  dispatchMock = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

describe("DepartmentDefaultsDialog", () => {
  it("hydrates existing defaults and preserves mcpServers and effort when unchanged", async () => {
    const nextMeta: DepartmentMetaSnapshot = { ...EMPTY_META, defaults: { Engineering: { approvalMode: "auto" } } };
    saveDefaultsMock.mockResolvedValueOnce({ section: "Engineering", defaults: nextMeta.defaults!.Engineering, departmentMeta: nextMeta });

    const { onClose } = await mountDialog({
      instances: [CODEX],
      departmentMeta: {
        ...EMPTY_META,
        defaults: {
          Engineering: {
            approvalMode: "auto",
            modelSelection: { instanceId: "codex", model: "gpt-5.4", effort: "high" },
            mcpServers: ["github", "linear"],
            soul: "  Keep answers concise  ",
          },
        },
      },
    });

    expect(dialog().getAttribute("role")).toBe("dialog");
    expect(dialog().getAttribute("aria-modal")).toBe("true");
    expect(dialog().getAttribute("data-department-defaults-dialog")).toBe("Engineering");
    expect(approvalSelect().value).toBe("auto");
    expect(modelSelect()!.value).toBe("codex::gpt-5.4");
    expect(soulInput().value).toBe("  Keep answers concise  ");

    await act(async () => { saveButton().click(); });

    expect(saveDefaultsMock).toHaveBeenCalledExactlyOnceWith("Engineering", {
      approvalMode: "auto",
      modelSelection: { instanceId: "codex", model: "gpt-5.4", effort: "high" },
      mcpServers: ["github", "linear"],
      soul: "Keep answers concise",
    });
    expect(dispatchMock).toHaveBeenCalledExactlyOnceWith({ type: "departmentMeta", departmentMeta: nextMeta });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("filters model choices to available, authenticated, writable instances and omits model select when empty", async () => {
    await mountDialog({
      instances: [
        makeInstance({ instanceId: "codex", displayName: "Codex", models: { default: "gpt-5.4", options: [{ id: "gpt-5.4", label: "GPT-5.4" }] } }),
        makeInstance({ instanceId: "local-cli", displayName: "", snapshot: { state: "available" }, models: { default: "raw-model", options: [{ id: "raw-model", label: "" }] } }),
        makeInstance({ instanceId: "offline", displayName: "Offline", snapshot: { state: "unavailable", authenticated: true } }),
        makeInstance({ instanceId: "logged-out", displayName: "Logged Out", snapshot: { state: "available", authenticated: false } }),
        makeInstance({ instanceId: "managed-ro", displayName: "Company RO", readOnly: true }),
      ],
    });

    const options = [...modelSelect()!.options].map((opt) => ({ value: opt.value, label: opt.textContent }));
    expect(options).toEqual([
      { value: "", label: t("team.defaults.inherit") },
      { value: "codex::gpt-5.4", label: "Codex · GPT-5.4" },
      { value: "local-cli::raw-model", label: "local-cli · raw-model" },
    ]);

    await mountDialog(
      { instances: [makeInstance({ instanceId: "ro", readOnly: true })] },
      { fresh: true },
    );
    expect(selects()).toHaveLength(1);
    expect(modelSelect()).toBeUndefined();
  });

  it("renders staleModelChoice fallback when saved modelSelection is missing from eligible instances", async () => {
    saveDefaultsMock.mockResolvedValueOnce({ section: "Ops", defaults: null, departmentMeta: EMPTY_META });

    await mountDialog(
      {
        instances: [makeInstance({ instanceId: "ro", readOnly: true })],
        departmentMeta: {
          ...EMPTY_META,
          defaults: {
            Ops: { modelSelection: { instanceId: "retired", model: "legacy-1", effort: "medium" } },
          },
        },
      },
      { section: "Ops" },
    );

    const options = [...modelSelect()!.options].map((opt) => ({ value: opt.value, label: opt.textContent }));
    expect(options).toEqual([
      { value: "", label: t("team.defaults.inherit") },
      { value: "retired::legacy-1", label: "retired · legacy-1" },
    ]);
    expect(modelSelect()!.value).toBe("retired::legacy-1");

    await act(async () => { saveButton().click(); });
    expect(saveDefaultsMock).toHaveBeenCalledExactlyOnceWith("Ops", {
      approvalMode: null,
      modelSelection: { instanceId: "retired", model: "legacy-1", effort: "medium" },
      mcpServers: null,
      soul: null,
    });
  });

  it("drops effort when switching models and sends null for cleared fields", async () => {
    saveDefaultsMock.mockResolvedValue({ section: "Design", defaults: null, departmentMeta: EMPTY_META });

    await mountDialog(
      {
        instances: [CODEX],
        departmentMeta: {
          ...EMPTY_META,
          defaults: {
            Design: { approvalMode: "ask", modelSelection: { instanceId: "codex", model: "gpt-5.4", effort: "xhigh" }, mcpServers: [], soul: "Original soul" },
          },
        },
      },
      { section: "Design" },
    );

    await pickOption(modelSelect()!, "codex::gpt-5.4-mini");
    await act(async () => { saveButton().click(); });

    expect(saveDefaultsMock).toHaveBeenNthCalledWith(1, "Design", {
      approvalMode: "ask",
      modelSelection: { instanceId: "codex", model: "gpt-5.4-mini" },
      mcpServers: null,
      soul: "Original soul",
    });
    expect("effort" in saveDefaultsMock.mock.calls[0]![1].modelSelection).toBe(false);

    await mountDialog(
      {
        instances: [CODEX],
        departmentMeta: { ...EMPTY_META, defaults: { Design: { approvalMode: "ask", modelSelection: { instanceId: "codex", model: "gpt-5.4" }, soul: "Old" } } },
      },
      { section: "Design", fresh: true },
    );

    await pickOption(approvalSelect(), "");
    await pickOption(modelSelect()!, "");
    await act(async () => { setTextarea(soulInput(), "   \n  "); });
    await act(async () => { saveButton().click(); });

    expect(saveDefaultsMock).toHaveBeenNthCalledWith(2, "Design", {
      approvalMode: null,
      modelSelection: null,
      mcpServers: null,
      soul: null,
    });
  });

  it("blocks closing via backdrop, Escape, Close, and Cancel while saving", async () => {
    let resolveSave!: (value: { section: string; defaults: null; departmentMeta: DepartmentMetaSnapshot }) => void;
    saveDefaultsMock.mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve; }));

    const { onClose } = await mountDialog();
    await act(async () => { saveButton().click(); });

    expect(saveButton().disabled).toBe(true);
    expect(closeButton().disabled).toBe(true);
    expect(cancelButton().disabled).toBe(true);

    await act(async () => {
      dialog().dispatchEvent(new MouseEvent("click", { bubbles: true }));
      dialog().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      closeButton().click();
      cancelButton().click();
    });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => { resolveSave({ section: "Engineering", defaults: null, departmentMeta: EMPTY_META }); });
    expect(dispatchMock).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("shows an error alert on save failure, restores closeability, and clears error on retry", async () => {
    saveDefaultsMock
      .mockRejectedValueOnce(new Error("Server rejected defaults"))
      .mockRejectedValueOnce("non-error failure")
      .mockResolvedValueOnce({ section: "Engineering", defaults: null, departmentMeta: EMPTY_META });

    const { onClose } = await mountDialog();

    await act(async () => { saveButton().click(); });
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe("Server rejected defaults");
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(saveButton().disabled).toBe(false);
    expect(cancelButton().disabled).toBe(false);

    await act(async () => {
      dialog().dispatchEvent(new MouseEvent("click", { bubbles: true }));
      dialog().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      cancelButton().click();
    });
    expect(onClose).toHaveBeenCalledTimes(3);

    await act(async () => { saveButton().click(); });
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(t("team.defaults.saveFailed"));

    await act(async () => { saveButton().click(); });
    expect(dialog().querySelector('[role="alert"]')).toBeNull();
    expect(dispatchMock).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledTimes(4);
  });
});
