// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GithubSignInStatus } from "../../../shared/github-sign-in";
import { COPY_FEEDBACK_MS } from "@/lib/copy-text";
import {
  GITHUB_APPLICATIONS_URL,
  GITHUB_NEW_TOKEN_URL,
  GITHUB_TOKENS_URL,
  type GithubSignInStore,
  type GithubSignInView,
} from "@/lib/github-sign-in";
import { t } from "@/lib/i18n";
import { GithubMark, GithubSignInDetails, githubHeadline } from "./GithubSignInDetails";

let host: HTMLDivElement;
let root: Root;

function makeView(overrides: Partial<GithubSignInView> = {}): GithubSignInView {
  return {
    phase: "ready",
    status: { state: "signed-out", download: false },
    busy: null,
    refused: false,
    error: null,
    ...overrides,
  };
}

function makeStore(overrides: Partial<GithubSignInStore> = {}): GithubSignInStore {
  return {
    subscribe: () => () => {},
    snapshot: () => makeView(),
    refresh: vi.fn(async () => {}),
    fresh: vi.fn(async () => {}),
    start: vi.fn(async () => true),
    cancel: vi.fn(async () => true),
    signOut: vi.fn(async () => true),
    saveToken: vi.fn(async () => true),
    polling: () => false,
    ...overrides,
  };
}

async function renderNode(node: ReturnType<typeof createElement>): Promise<void> {
  await act(async () => { root.render(node); });
}

async function click(el: Element | null): Promise<void> {
  expect(el).not.toBeNull();
  await act(async () => { el!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
}

async function setInputValue(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submitForm(form: HTMLFormElement | null): Promise<void> {
  expect(form).not.toBeNull();
  await act(async () => { form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("githubHeadline & GithubMark", () => {
  it("derives headline copy across null and all 5 sign-in states", () => {
    expect(githubHeadline(makeView({ status: null }))).toBe(t("githubSignIn.pitch"));
    expect(githubHeadline(makeView({ status: { state: "signed-out", download: false } }))).toBe(t("githubSignIn.pitch"));
    expect(githubHeadline(makeView({ status: { state: "installing" } }))).toBe(t("githubSignIn.preparing"));
    expect(githubHeadline(makeView({
      status: { state: "signing-in", code: "ABCD1234", verificationUrl: "https://github.com/login/device", expiresAt: Date.now() + 60_000 },
    }))).toBe(t("githubSignIn.typeCode"));
    expect(githubHeadline(makeView({
      status: { state: "signed-in", login: "octocat", source: "mausbot", scopes: [], checkedAt: null },
    }))).toBe(t("githubSignIn.connectedAs", { login: "octocat" }));
    expect(githubHeadline(makeView({
      status: { state: "invalid", login: "octocat", source: "token", reason: "revoked" },
    }))).toBe(t("githubSignIn.pitch"));
  });

  it("renders GithubMark with plate by default and bare svg when plate is false", async () => {
    await renderNode(createElement(GithubMark));
    expect(host.firstElementChild?.tagName).toBe("SPAN");
    expect(host.querySelector("span > svg")).not.toBeNull();

    await renderNode(createElement(GithubMark, { plate: false }));
    expect(host.firstElementChild?.tagName).toBe("svg");
  });
});

describe("GithubSignInDetails", () => {
  it("renders invalid, download, lastOutcome (suppressed when refused), and error alert", async () => {
    const outcomes: Array<"expired" | "failed" | "cancelled"> = ["expired", "failed", "cancelled"];
    for (const outcome of outcomes) {
      await renderNode(createElement(GithubSignInDetails, {
        view: makeView({
          status: { state: "signed-out", download: true, last: { outcome, at: 1_700_000_000_000 } },
        }),
      }));
      expect(host.textContent).toContain(t("githubSignIn.download"));
      expect(host.querySelector(`[data-github-last="${outcome}"]`)).not.toBeNull();
    }

    await renderNode(createElement(GithubSignInDetails, {
      view: makeView({
        status: { state: "invalid", login: "octocat", source: "token", reason: "expired", last: { outcome: "expired", at: 1_700_000_000_000 } },
        error: "githubSignIn.failed",
      }),
    }));
    expect(host.querySelector("[data-github-invalid]")?.textContent).toBe(t("githubSignIn.invalid"));
    expect(host.querySelector('[data-github-last="expired"]')).not.toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("githubSignIn.failed"));

    // Refused hides download and lastOutcome hints while keeping invalid and error visible.
    await renderNode(createElement(GithubSignInDetails, {
      view: makeView({
        refused: true,
        status: { state: "signed-out", download: true, last: { outcome: "failed", at: 1_700_000_000_000 } },
      }),
    }));
    expect(host.textContent).not.toContain(t("githubSignIn.download"));
    expect(host.querySelector("[data-github-last]")).toBeNull();
    expect(host.querySelector("[data-github-refused]")).not.toBeNull();
  });

  it("renders DeviceCode formatting, copy feedback timer, external open, and blocks unsafe device URLs", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const openExternal = vi.fn(async () => {});
    vi.stubGlobal("ogb", { openExternal });

    const expiresAt = Date.now() + 300_000;
    const validStatus: GithubSignInStatus = {
      state: "signing-in",
      code: "abcd1234",
      verificationUrl: "https://github.com/login/device",
      expiresAt,
    };

    await renderNode(createElement(GithubSignInDetails, { view: makeView({ status: validStatus, refused: true }) }));
    expect(host.querySelector("[data-github-refused]")).toBeNull();
    expect(host.querySelector("[data-github-code]")?.textContent).toBe("ABCD-1234");
    expect(host.querySelector(".sr-only")?.textContent).toContain("A B C D, 1 2 3 4");

    const copyBtn = host.querySelector<HTMLButtonElement>(`button[aria-label="${t("githubSignIn.copyCode")}"]`);
    await click(copyBtn);
    await act(async () => { await Promise.resolve(); });
    expect(writeText).toHaveBeenCalledWith("ABCD-1234");
    expect(host.querySelector('[aria-live="polite"]')?.textContent).toBe(t("githubSignIn.copied"));

    await act(async () => { await vi.advanceTimersByTimeAsync(COPY_FEEDBACK_MS); });
    expect(host.querySelector('[aria-live="polite"]')?.textContent).toBe("");

    const openLink = host.querySelector<HTMLAnchorElement>("[data-github-open]");
    expect(openLink?.getAttribute("href")).toBe("https://github.com/login/device");
    await click(openLink);
    expect(openExternal).toHaveBeenCalledWith("https://github.com/login/device");

    // Non-GitHub or query-injected device URLs must not render an external link.
    for (const badUrl of [
      "https://evil.example/login/device",
      "http://github.com/login/device",
      "https://github.com/login/device?redirect=https://evil.example",
      "javascript:alert(1)",
    ]) {
      await renderNode(createElement(GithubSignInDetails, {
        view: makeView({ status: { state: "signing-in", code: "abcd1234", verificationUrl: badUrl, expiresAt } }),
      }));
      expect(host.querySelector("[data-github-open]")).toBeNull();
    }
  });

  it("renders SignedIn source, orgs, cliReason, and source-specific manage link", async () => {
    const openExternal = vi.fn(async () => {});
    vi.stubGlobal("ogb", { openExternal });

    await renderNode(createElement(GithubSignInDetails, {
      view: makeView({
        refused: true,
        status: { state: "signed-in", login: "octocat", source: "cli", scopes: ["repo"], orgs: ["acme", "", "maus"], checkedAt: null },
      }),
    }));
    expect(host.querySelector("[data-github-refused]")).toBeNull();
    expect(host.querySelector("[data-github-cli-reason]")).not.toBeNull();
    expect(host.textContent).toContain("acme");
    expect(host.textContent).toContain("maus");

    const cliLink = host.querySelector<HTMLAnchorElement>("a");
    expect(cliLink?.getAttribute("href")).toBe(GITHUB_APPLICATIONS_URL);
    await click(cliLink);
    expect(openExternal).toHaveBeenCalledWith(GITHUB_APPLICATIONS_URL);

    await renderNode(createElement(GithubSignInDetails, {
      view: makeView({
        status: { state: "signed-in", login: "octocat", source: "token", scopes: [], checkedAt: 1_700_000_000_000 },
      }),
    }));
    expect(host.querySelector("[data-github-cli-reason]")).toBeNull();
    expect(host.querySelector("a")?.getAttribute("href")).toBe(GITHUB_TOKENS_URL);
  });

  it("handles refused TokenForm toggle, empty guard, token submit/clear, busy state, and new-token link", async () => {
    const openExternal = vi.fn(async () => {});
    vi.stubGlobal("ogb", { openExternal });
    const store = makeStore();

    await renderNode(createElement(GithubSignInDetails, {
      view: makeView({ refused: true, status: { state: "signed-out", download: false } }),
      store,
    }));

    const pasteBtn = host.querySelector<HTMLButtonElement>('[data-github-refused] button[aria-expanded="false"]');
    await click(pasteBtn);

    const form = host.querySelector<HTMLFormElement>("[data-github-token-form]");
    const input = host.querySelector<HTMLInputElement>('input[name="github-token"]')!;
    const submitBtn = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(input.type).toBe("password");
    expect(submitBtn.disabled).toBe(true);

    // Whitespace-only input keeps submit disabled and never calls saveToken.
    await setInputValue(input, "   ");
    expect(submitBtn.disabled).toBe(true);
    await submitForm(form);
    expect(store.saveToken).not.toHaveBeenCalled();

    // Valid token trims whitespace, calls saveToken, and clears input immediately.
    await setInputValue(input, "  github_pat_example123  ");
    expect(submitBtn.disabled).toBe(false);
    await submitForm(form);
    expect(store.saveToken).toHaveBeenCalledTimes(1);
    expect(store.saveToken).toHaveBeenCalledWith("github_pat_example123");
    expect(input.value).toBe("");

    const createLink = host.querySelector<HTMLAnchorElement>(`a[href="${GITHUB_NEW_TOKEN_URL}"]`);
    await click(createLink);
    expect(openExternal).toHaveBeenCalledWith(GITHUB_NEW_TOKEN_URL);

    // Busy token state disables input/submit and shows checking spinner; error renders alert.
    await renderNode(createElement(GithubSignInDetails, {
      view: makeView({ refused: true, busy: "token", error: "githubSignIn.tokenRejected" }),
      store,
    }));
    expect(host.querySelector<HTMLInputElement>('input[name="github-token"]')?.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
    expect(host.querySelector(`svg[aria-label="${t("common.checking")}"]`)).not.toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("githubSignIn.tokenRejected"));
  });
});
