// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale, t } from "@/lib/i18n";
import type { ConfigStatus, InstanceInfo } from "@/state/store";

const fixture = vi.hoisted(() => ({
  api: vi.fn(),
  dispatch: vi.fn(),
  refreshInstances: vi.fn(async () => {}),
  keySaved: vi.fn(),
  instances: [] as InstanceInfo[],
  config: null as ConfigStatus | null,
  advanced: false,
}));

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: fixture.api,
  };
});

vi.mock("@/state/store-select", () => ({
  useStoreActions: () => ({
    dispatch: fixture.dispatch,
    refreshInstances: fixture.refreshInstances,
  }),
  useStoreSelector: (selector: (state: { instances: InstanceInfo[]; config: ConfigStatus | null }) => unknown) =>
    selector({ instances: fixture.instances, config: fixture.config }),
}));

vi.mock("@/lib/product-events", () => ({
  keySaved: fixture.keySaved,
}));

vi.mock("@/lib/interface-mode", () => ({
  useAdvancedMode: () => fixture.advanced,
}));

vi.mock("./OpenAiCompatCustomHeaders", () => ({
  OpenAiCompatCustomHeaders: ({ server }: { server: InstanceInfo }) =>
    createElement("div", { "data-testid": `custom-headers-${server.instanceId}` }, "headers"),
}));

const {
  BuiltInReplyWait,
  GEMINI_PRESET,
  GeminiServer,
  LM_STUDIO_PLACEHOLDER_KEY,
  LmStudioServer,
  OtherOpenAiCompatServers,
  REPLY_WAIT_CHOICES,
  hasGeminiServer,
  lmStudioBaseUrl,
  modelIds,
  originChanged,
} = await import("./OpenAiCompatServerList");

type AddedInstanceInfo = InstanceInfo & { managedModels?: string[]; placeholderKey?: boolean };

function makeInstance(overrides: Partial<AddedInstanceInfo> & { instanceId: string; displayName: string }): AddedInstanceInfo {
  return {
    driverKind: "openai-compat",
    snapshot: { state: "available" },
    models: { default: "", options: [] },
    ...overrides,
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function setSelectValue(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  setter?.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.api.mockReset();
  fixture.dispatch.mockReset();
  fixture.refreshInstances.mockReset().mockResolvedValue(undefined);
  fixture.keySaved.mockReset();
  fixture.instances = [];
  fixture.config = null;
  fixture.advanced = false;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setLocale("en");
});

describe("OpenAiCompatServerList pure helpers", () => {
  it("parses and deduplicates model IDs across ASCII/CJK commas and whitespace", () => {
    expect(modelIds(" gpt-4o, llama3，qwen2.5、gpt-4o\n  deepseek-r1  ")).toEqual([
      "gpt-4o",
      "llama3",
      "qwen2.5",
      "deepseek-r1",
    ]);
    expect(modelIds(" , ， 、  ")).toEqual([]);
  });

  it("detects origin changes including scheme/host/port while ignoring path changes and invalid URLs", () => {
    expect(originChanged(undefined, "https://api.example.com/v1")).toBe(true);
    expect(originChanged("https://api.example.com/v1", "https://api.example.com/v2")).toBe(false);
    expect(originChanged("https://api.example.com/v1", "http://api.example.com/v1")).toBe(true);
    expect(originChanged("https://api.example.com:8443/v1", "https://api.example.com:9443/v1")).toBe(true);
    expect(originChanged("https://api.example.com/v1", "not a url")).toBe(false);
  });

  it("builds valid LM Studio localhost URLs and rejects invalid ports", () => {
    expect(lmStudioBaseUrl("1234")).toBe("http://127.0.0.1:1234/v1");
    expect(lmStudioBaseUrl(" 65535 ")).toBe("http://127.0.0.1:65535/v1");
    expect(lmStudioBaseUrl("0")).toBeNull();
    expect(lmStudioBaseUrl("01234")).toBeNull();
    expect(lmStudioBaseUrl("65536")).toBeNull();
    expect(lmStudioBaseUrl("abc")).toBeNull();
    expect(lmStudioBaseUrl("")).toBeNull();
  });

  it("exposes reply wait choices, Gemini preset, and detects existing Gemini servers by origin", () => {
    expect(REPLY_WAIT_CHOICES).toEqual([5, 10, 20, 30, 60]);
    expect(GEMINI_PRESET).toEqual({
      name: "Google Gemini",
      url: "https://generativelanguage.googleapis.com/v1beta/openai",
    });

    expect(hasGeminiServer([])).toBe(false);
    expect(
      hasGeminiServer([
        makeInstance({ instanceId: "openaiCompat", displayName: "Built-in", url: GEMINI_PRESET.url }),
        makeInstance({ instanceId: "openai-compat-bad", displayName: "Broken", url: "not-a-url" }),
      ]),
    ).toBe(false);
    expect(
      hasGeminiServer([
        makeInstance({
          instanceId: "openai-compat-gem",
          displayName: "My Gemini",
          url: "https://generativelanguage.googleapis.com/v1/openai",
        }),
      ]),
    ).toBe(true);
  });
});

describe("BuiltInReplyWait", () => {
  it("renders nothing when built-in openaiCompat server or URL is absent", async () => {
    await act(async () => {
      root.render(createElement(BuiltInReplyWait));
    });
    expect(container.innerHTML).toBe("");

    fixture.instances = [makeInstance({ instanceId: "openaiCompat", displayName: "Ollama" })];
    await act(async () => {
      root.render(createElement(BuiltInReplyWait));
    });
    expect(container.innerHTML).toBe("");
  });

  it("renders custom saved wait values, patches replyWaitMinutes, dispatches updated instances, and displays errors", async () => {
    const builtIn = makeInstance({
      instanceId: "openaiCompat",
      displayName: "Local Ollama",
      replyWaitMinutes: 15,
    });
    fixture.instances = [builtIn];
    fixture.config = { openaiCompat: { url: "http://127.0.0.1:11434/v1", configured: true } } as ConfigStatus;

    const updatedInstances = [{ ...builtIn, replyWaitMinutes: 30 }];
    fixture.api.mockResolvedValueOnce({ instances: updatedInstances });

    await act(async () => {
      root.render(createElement(BuiltInReplyWait));
    });

    const select = container.querySelector<HTMLSelectElement>("select")!;
    expect(select).not.toBeNull();
    expect(select.value).toBe("15");
    expect([...select.querySelectorAll("option")].map((opt) => opt.value)).toEqual([
      "",
      "5",
      "10",
      "15",
      "20",
      "30",
      "60",
    ]);

    await act(async () => {
      setSelectValue(select, "30");
    });

    expect(fixture.api).toHaveBeenCalledWith("/api/instances/openaiCompat", {
      method: "PATCH",
      body: JSON.stringify({ replyWaitMinutes: 30 }),
    });
    expect(fixture.dispatch).toHaveBeenCalledWith({
      type: "instances",
      instances: updatedInstances,
    });

    fixture.api.mockRejectedValueOnce(new Error("Save rejected"));
    await act(async () => {
      setSelectValue(select, "");
    });
    expect(fixture.api).toHaveBeenLastCalledWith("/api/instances/openaiCompat", {
      method: "PATCH",
      body: JSON.stringify({ replyWaitMinutes: null }),
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Save rejected");
  });
});

describe("OtherOpenAiCompatServers", () => {
  it("shows empty state, fills Gemini preset, and submits a new server with parsed models and advanced local flag", async () => {
    fixture.advanced = true;
    const createdInstances = [
      makeInstance({
        instanceId: "openai-compat-gem",
        displayName: GEMINI_PRESET.name,
        url: GEMINI_PRESET.url,
      }),
    ];
    fixture.api.mockResolvedValueOnce({ instances: createdInstances });

    await act(async () => {
      root.render(createElement(OtherOpenAiCompatServers));
    });

    expect(container.textContent).toContain(t("apiInstances.empty"));

    const presetButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === t("apiInstances.geminiPreset"),
    )!;
    const addButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === t("apiInstances.add"),
    )!;
    expect(addButton.disabled).toBe(true);

    await act(async () => {
      presetButton.click();
    });
    expect(container.textContent).toContain(t("apiInstances.geminiKeyHint"));

    const keyInput = container.querySelector<HTMLInputElement>(`input[aria-label="${t("apiInstances.key")}"]`)!;
    const modelsInput = container.querySelector<HTMLInputElement>(`input[aria-label="${t("apiInstances.models")}"]`)!;
    const localCheckbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;

    await act(async () => {
      setInputValue(keyInput, "  sk-gem-123  ");
      setInputValue(modelsInput, "gemini-2.5-pro, gemini-2.5-flash");
      localCheckbox.click();
    });

    expect(addButton.disabled).toBe(false);
    await act(async () => {
      addButton.click();
    });

    expect(fixture.api).toHaveBeenCalledWith("/api/instances/openai-compat", {
      method: "POST",
      body: JSON.stringify({
        displayName: GEMINI_PRESET.name,
        url: GEMINI_PRESET.url,
        key: "sk-gem-123",
        models: ["gemini-2.5-pro", "gemini-2.5-flash"],
        local: true,
      }),
    });
    expect(fixture.keySaved).toHaveBeenCalledWith("custom_endpoint", "settings", "unverified");
    expect(fixture.dispatch).toHaveBeenCalledWith({
      type: "instances",
      instances: createdInstances,
    });
  });

  it("edits an added server, requires a key on origin change, enforces model limit, refreshes models, and deletes", async () => {
    fixture.advanced = true;
    const server = makeInstance({
      instanceId: "openai-compat-vllm",
      displayName: "vLLM Box",
      url: "https://old.example.com/v1",
      managedModels: ["model-a"],
    });
    fixture.instances = [server];

    await act(async () => {
      root.render(createElement(OtherOpenAiCompatServers));
    });

    const editBtn = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${t("apiInstances.editServer", { name: "vLLM Box" })}"]`,
    )!;
    await act(async () => {
      editBtn.click();
    });
    expect(editBtn.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector('[data-testid="custom-headers-openai-compat-vllm"]')).not.toBeNull();

    const urlInput = container.querySelector<HTMLInputElement>(
      `input[aria-label="${t("apiInstances.urlFor", { name: "vLLM Box" })}"]`,
    )!;
    const keyInput = container.querySelector<HTMLInputElement>(
      `input[aria-label="${t("apiInstances.keyFor", { name: "vLLM Box" })}"]`,
    )!;
    const modelsInput = container.querySelector<HTMLInputElement>(
      `input[aria-label="${t("apiInstances.modelsFor", { name: "vLLM Box" })}"]`,
    )!;
    const saveBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === t("common.save"),
    )!;

    await act(async () => {
      setInputValue(urlInput, "https://new.example.com/v1/");
    });
    expect(saveBtn.disabled).toBe(true);
    expect(container.textContent).toContain(t("apiInstances.newHostKey"));

    await act(async () => {
      setInputValue(keyInput, "sk-new-host");
      setInputValue(modelsInput, Array.from({ length: 65 }, (_, i) => `m${i}`).join(", "));
    });
    expect(saveBtn.disabled).toBe(false);

    await act(async () => {
      saveBtn.click();
    });
    expect(fixture.api).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      t("apiInstances.modelsLimit", { count: 64, length: 200 }),
    );

    fixture.api.mockResolvedValueOnce({ warning: "unreadable" });
    await act(async () => {
      setInputValue(modelsInput, "model-a, model-b");
    });
    await act(async () => {
      saveBtn.click();
    });

    expect(fixture.api).toHaveBeenCalledWith("/api/instances/openai-compat-vllm", {
      method: "PATCH",
      body: JSON.stringify({
        models: ["model-a", "model-b"],
        url: "https://new.example.com/v1",
        apiKey: "sk-new-host",
      }),
    });
    expect(fixture.refreshInstances).toHaveBeenCalledWith({ reportErrors: true });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(t("apiInstances.modelsUnreadable"));

    fixture.api.mockResolvedValueOnce({ instances: [server] });
    const refreshBtn = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${t("apiInstances.refreshModels", { name: "vLLM Box" })}"]`,
    )!;
    await act(async () => {
      refreshBtn.click();
    });
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/openai-compat-vllm/refresh-models", {
      method: "POST",
    });

    fixture.api.mockResolvedValueOnce({ instances: [] });
    const removeBtn = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${t("apiInstances.remove", { name: "vLLM Box" })}"]`,
    )!;
    await act(async () => {
      removeBtn.click();
    });
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/openai-compat-vllm", {
      method: "DELETE",
    });
  });
});

describe("LmStudioServer and GeminiServer presets", () => {
  it("submits LM Studio with placeholder key when token is blank and disables when already added", async () => {
    fixture.api.mockResolvedValueOnce({ instances: [] });
    await act(async () => {
      root.render(createElement(LmStudioServer));
    });

    const addBtn = container.querySelector<HTMLButtonElement>("button")!;
    expect(container.textContent).toContain("http://127.0.0.1:1234/v1");
    expect(addBtn.disabled).toBe(false);

    await act(async () => {
      addBtn.click();
    });
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/openai-compat", {
      method: "POST",
      body: JSON.stringify({
        displayName: "LM Studio",
        url: "http://127.0.0.1:1234/v1",
        key: LM_STUDIO_PLACEHOLDER_KEY,
        catalog: "lmstudio",
      }),
    });

    fixture.instances = [
      makeInstance({
        instanceId: "openai-compat-lm",
        displayName: "LM Studio",
        url: "http://127.0.0.1:1234/v1",
      }),
    ];
    await act(async () => {
      root.render(createElement<{ heading?: boolean }>(LmStudioServer, { heading: false }));
    });
    expect(container.textContent).not.toContain(t("lmStudio.title"));
    expect(container.querySelector<HTMLButtonElement>("button")!.disabled).toBe(true);
    expect(container.textContent).toContain(t("lmStudio.added"));
  });

  it("adds a Gemini server with trimmed key and surfaces API failure", async () => {
    fixture.api.mockRejectedValueOnce(new Error("Invalid Gemini key"));
    await act(async () => {
      root.render(createElement(GeminiServer));
    });

    const keyInput = container.querySelector<HTMLInputElement>("input")!;
    const addBtn = container.querySelector<HTMLButtonElement>("button")!;
    expect(addBtn.disabled).toBe(true);

    await act(async () => {
      setInputValue(keyInput, "  AIza-secret  ");
    });
    expect(addBtn.disabled).toBe(false);

    await act(async () => {
      addBtn.click();
    });
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/openai-compat", {
      method: "POST",
      body: JSON.stringify({
        displayName: GEMINI_PRESET.name,
        url: GEMINI_PRESET.url,
        key: "AIza-secret",
      }),
    });
    expect(container.textContent).toContain("Invalid Gemini key");
  });
});
