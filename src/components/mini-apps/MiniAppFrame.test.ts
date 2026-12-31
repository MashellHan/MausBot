// @vitest-environment happy-dom
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Window as HappyWindow } from "happy-dom";
import type { MiniAppDocument, MiniAppQueryResult, MiniAppState } from "../../../shared/mini-apps";

const fixture = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", () => ({
  api: fixture.api,
  ApiError: class ApiError extends Error { constructor(message: string, readonly status: number, readonly body?: Record<string, unknown>) { super(message); } },
}));

import { ApiError } from "@/state/store";
import { setActivePwaAuth } from "@/lib/pwa-transport";
import { AgentRoleEditor } from "./AgentRoleEditor";
import { MiniAppFrame, mountMiniAppFrame } from "./MiniAppFrame";
import { clearMiniAppClientCache } from "./mini-app-client-cache";
import { miniAppFrameDocument, MINI_APP_CSP } from "./mini-app-document";
import { AppDocs } from "../../../server/app-docs";
import { MiniApps } from "../../../server/mini-apps/registry";
import { removeTempDir } from "../../../server/testing/cleanup";
import type { LocalAgentTeamsResponse } from "../../../shared/local-dashboard";

const app = {
  id: "app_demo", slug: "demo", title: "Sample report", description: "Synthetic data only", status: "active" as const,
  revision: 3, templateVersion: 1, publisherBotIds: [], createdAt: 1, updatedAt: 2,
};
const document: MiniAppDocument = {
  app, html: "<!DOCTYPE html><html><body><p>Fixture page</p></body></html>", versions: [{ version: 1, createdAt: 1, title: "Sample report" }],
  bindings: [{ id: "ledger", datasetId: "dataset_demo", source: { schema: "main", table: "entries" },
    fields: { amount: { column: "amount", sourceType: "VARCHAR", as: "decimal", scale: 2 } },
    queries: { summary: { kind: "aggregate", groupBy: ["currency"], measures: [{ name: "amount", op: "sum", field: "amount" }], parameters: { currency: { type: "text", optional: true } }, filters: [], orderBy: [], pageSize: 100 } },
  }],
};
const state: MiniAppState = { appId: app.id, revision: 3, templateVersion: 1, status: "active", data: [{ datasetId: "dataset_demo", revision: 7 }] };
const page: MiniAppQueryResult = { columns: [{ name: "amount", type: "decimal" }], rows: [["-12.34"]], revision: 7 };
const teamDocument: MiniAppDocument = { ...document, app: { ...app, dashboardIdentity: "agent-team",
  dashboard: { kind: "agent-team", renderer: "html", htmlRole: "primary", editableFields: ["title", "description"],
    resources: ["teams", "activity", "configuration", "team-rules", "skill"] } }, bindings: [] };
const managedTeamDocument: MiniAppDocument = { ...teamDocument, app: { ...teamDocument.app, release: {
  packageId: "mashellhan.agent-team", appVersion: "0.1.4", sourceCommit: "a".repeat(40),
  tag: "mini-app/agent-team/v0.1.4", requires: ["agent-team-v1"], htmlSha256: "b".repeat(64),
  htmlBytes: 16, queriesSha256: "c".repeat(64), queriesBytes: 8,
} } };
const usageDocument: MiniAppDocument = { ...document, app: { ...app, title: "Activities", dashboardIdentity: "usage",
  dashboard: { kind: "usage", renderer: "html", htmlRole: "primary", editableFields: ["title", "description"], resources: ["usage"] } }, bindings: [] };
const usageState: MiniAppState = { ...state, data: [] };
let container: HTMLDivElement;

function send(view: Window, data: unknown) {
  window.dispatchEvent(new MessageEvent("message", { source: view as unknown as MessageEventSource, data }));
}

beforeEach(() => {
  clearMiniAppClientCache();
  vi.stubGlobal("ogb", { platform: "darwin", app: { version: "fixture", ownPage: true, blocksOpaqueFrameNavigation: true } });
  fixture.api.mockReset().mockResolvedValue(page);
  container = window.document.createElement("div");
  window.document.body.append(container);
});

afterEach(() => { clearMiniAppClientCache(); setActivePwaAuth(null); container.remove(); window.document.body.innerHTML = ""; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("persistent Mini App frame", () => {
  it("opens the native Agent MD editor from the current managed frame and accepts only its exact member target", () => {
    Object.defineProperties(container, { clientWidth: { value: 500 }, clientHeight: { value: 500 } });
    vi.spyOn(window.document, "visibilityState", "get").mockReturnValue("visible");
    const onAgentRoleEdit = vi.fn();
    const mount = mountMiniAppFrame({ container, document: managedTeamDocument, state: { ...state, data: [] }, onRevoked: vi.fn(), onAgentRoleEdit });
    const view = mount.iframe.contentWindow!;
    const dispatch = (data: unknown, origin = "null") => window.dispatchEvent(new MessageEvent("message", {
      source: view as unknown as MessageEventSource, data, origin,
    }));
    const selection = { agentId: "w6:p1", occupantId: "o1234567890abcdef" };
    const request = { mausMiniApp: 1, type: "agent-md-edit", id: "mini:2", selection };
    expect(mount.iframe.srcdoc).toContain("openAgentEditor");
    try {
      dispatch(request);
      dispatch({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
      dispatch(request, "https://synthetic.invalid");
      dispatch({ ...request, selection: { ...selection, text: "# Unexpected" } });
      dispatch({ ...request, selection: { ...selection, path: "/tmp/private.md" } });
      expect(onAgentRoleEdit).not.toHaveBeenCalled();
      dispatch(request);
      expect(onAgentRoleEdit).toHaveBeenCalledExactlyOnceWith({ ...selection, appId: app.id, revision: 3 });
      mount.update({ ...state, revision: 4, data: [] });
      dispatch(request);
      expect(onAgentRoleEdit).toHaveBeenCalledTimes(1);
      expect(fixture.api).not.toHaveBeenCalled();
    } finally { mount.retire(); }
  });

  it("previews the unsaved Agent MD draft and keeps it when switching back to edit", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    fixture.api.mockResolvedValue({
      text: "# Original", hash: "original", documentId: "fixture", agentName: "Fixture agent",
      file: "roles/dev.md", sourcePath: "/fixture/roles/dev.md", memberNames: ["Fixture agent"], runtime: "codex",
    });
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(AgentRoleEditor, {
        selection: { agentId: "w6:p1", occupantId: "o1234567890abcdef", appId: app.id, revision: 3 },
        onClose: vi.fn(), onSaved: vi.fn(),
      })));
      const dialog = window.document.querySelector<HTMLDialogElement>("dialog[data-agent-role-editor]")!;
      const field = dialog.querySelector("textarea")!;
      const action = (label: string) => [...dialog.querySelectorAll("button")].find((button) => button.textContent === label)!;
      expect(field.hidden).toBe(false);
      expect(action("Preview").nextElementSibling?.textContent).toBe("Close");
      const draft = "# Unsaved heading\n\n- Item\n\n![Image](https://example.invalid/image.png)";
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, draft);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });

      act(() => action("Preview").click());
      expect(field.hidden).toBe(true);
      const preview = dialog.querySelector('[aria-label="Preview"]')!;
      expect(preview.querySelector("h1")?.textContent).toBe("Unsaved heading");
      expect(preview.querySelector("li")?.textContent).toBe("Item");
      expect(preview.querySelector("img")).toBeNull();

      act(() => action("Edit").click());
      expect(field.hidden).toBe(false);
      expect(field.value).toBe(draft);
      expect(action("Save").disabled).toBe(false);
      expect(fixture.api).toHaveBeenCalledTimes(1);

      act(() => action("Preview").click());
      fixture.api.mockRejectedValueOnce(new ApiError("Role changed", 409, {
        code: "conflict", current: "# Current role", currentHash: "current",
      }));
      await act(async () => action("Save").click());
      act(() => {
        action("Reload").focus();
        action("Reload").click();
      });
      const currentPreview = dialog.querySelector('[aria-label="Preview"]')!;
      expect(window.document.activeElement).toBe(currentPreview);
      expect(currentPreview.querySelector("h1")?.textContent).toBe("Current role");

      act(() => {
        action("Dismiss draft").focus();
        action("Dismiss draft").click();
      });
      expect(window.document.activeElement).toBe(currentPreview);
    } finally { act(() => root.unmount()); }
  });

  it("reopens Agent MD after the managed document advances within the same template version", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.spyOn(window.document, "visibilityState", "get").mockReturnValue("visible");
    fixture.api.mockImplementation(() => new Promise(() => {}));
    const root = createRoot(container);
    const render = (document: MiniAppDocument, revision: number) => act(() => root.render(createElement(MiniAppFrame, {
      document, state: { ...state, revision, data: [] }, onRevoked: vi.fn(),
    })));
    const selection = { agentId: "w6:p1", occupantId: "o1234567890abcdef" };
    const dispatch = (source: Window, data: unknown) => window.dispatchEvent(new MessageEvent("message", { source, data, origin: "null" }));
    const openEditor = (source: Window) => act(() => {
      dispatch(source, { jsonrpc: "2.0", method: "ui/notifications/initialized" });
      dispatch(source, { mausMiniApp: 1, type: "agent-md-edit", id: "mini:2", selection });
    });
    const dialog = () => window.document.querySelector("dialog[data-agent-role-editor]");
    try {
      render(managedTeamDocument, 3);
      const oldFrame = container.querySelector("iframe")!;
      Object.defineProperties(oldFrame.parentElement!, { clientWidth: { value: 500 }, clientHeight: { value: 500 } });
      const oldView = oldFrame.contentWindow!;
      openEditor(oldView);
      expect(dialog()).not.toBeNull();
      expect(fixture.api).toHaveBeenLastCalledWith(`/api/mini-apps/${app.id}/agent-md`, expect.objectContaining({
        method: "POST", body: JSON.stringify({ ...selection, expectedRevision: 3 }),
      }));

      render({ ...managedTeamDocument, app: { ...managedTeamDocument.app, title: "Renamed team", revision: 4 } }, 4);
      expect(oldFrame.isConnected).toBe(false);
      expect(dialog()).toBeNull();
      openEditor(oldView);
      expect(fixture.api).toHaveBeenCalledTimes(1);

      openEditor(container.querySelector("iframe")!.contentWindow!);
      expect(dialog()).not.toBeNull();
      expect(fixture.api).toHaveBeenLastCalledWith(`/api/mini-apps/${app.id}/agent-md`, expect.objectContaining({
        method: "POST", body: JSON.stringify({ ...selection, expectedRevision: 4 }),
      }));
    } finally { act(() => root.unmount()); }
  });

  it("carries an HTML SDK history selection through the existing frame and registry guards", async () => {
    const root = await mkdtemp(join(tmpdir(), "omb-mini-trace-"));
    const db = new DatabaseSync(":memory:");
    const owner = { writeAllowed: true, assertActive: () => undefined, canBind: () => true };
    const occupantId = "o1234567890abcdef";
    const agentId = "w6:p1";
    const streamId = "a".repeat(32);
    const before = `${streamId}.e42`;
    const selected = { resource: "activity", agentId, occupantId, history: 1, before };
    const snapshot = { agentId, status: "ready" as const, updatedAt: 1, truncated: false, events: [],
      history: { version: 1 as const, streamId, nextBefore: null } };
    const member = { id: agentId, occupantId, name: "Synthetic agent", kind: "codex", role: null, model: null,
      reasoningEffort: null, contextUsed: null, contextWindow: null, state: "working" as const, taskHint: null };
    const teams: LocalAgentTeamsResponse = { status: "ready", updatedAt: 1, teamCount: 1, teams: [{
      id: "w6", name: "Synthetic team", agentCount: 1, activeAgentCount: 1, agents: [member],
    }] };
    const readTeams = vi.fn(async () => teams);
    const readActivity = vi.fn(async () => snapshot);
    const unexpected = async () => { throw new Error("unexpected resource"); };
    const apps = new MiniApps({ docs: new AppDocs(root), data: {
      validateBinding: unexpected, readNamed: unexpected, listDatasets: async () => [],
    }, validPublisher: () => false, access: { database: () => db, write: (work) => work(db) }, dashboardProviders: {
      agents: { get: readTeams }, activity: { get: readActivity },
      configuration: { getAgent: unexpected, getTeamRules: unexpected, getSkill: unexpected }, usage: { get: unexpected },
    } });
    const child = new HappyWindow({ settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
    try {
      const html = await readFile("docs/examples/mini-apps/agent-team/index.html", "utf8");
      const published = await apps.publish(owner, { requestKey: "trace-fixture", expectedRevision: 0,
        slug: "trace-fixture", title: "Synthetic trace", description: "Synthetic activity fixture",
        bindings: [], dashboardKind: "agent-team", html }, undefined, true);
      const document = apps.document(owner, published.app.id);
      const state = await apps.state(owner, published.app.id);
      await expect(apps.dashboardRead(owner, published.app.id, {
        resource: "activity", agentId, occupantId, before, expectedRevision: state.revision,
      })).rejects.toMatchObject({ status: 400 });
      fixture.api.mockImplementation(async (_path, request) => apps.dashboardRead(owner, published.app.id, JSON.parse(request.body)));
      const mount = mountMiniAppFrame({ container, document, state, onRevoked: vi.fn() });
      try {
        const view = mount.iframe.contentWindow!;
        const posted = vi.spyOn(view, "postMessage");
        const sent: Array<Record<string, unknown>> = [];
        const parent = { postMessage: (message: Record<string, unknown>) => sent.push(message) };
        Object.defineProperty(child, "parent", { value: parent });
        child.eval(/<script>([\s\S]*?)<\/script>/.exec(miniAppFrameDocument(document, false).srcdoc)![1]!);
        const initialized = sent.find((message) => message.method === "ui/initialize")!;
        const reply = (data: unknown) => child.dispatchEvent(new child.MessageEvent("message", { source: parent as unknown as HappyWindow, data }));
        reply({ jsonrpc: "2.0", id: initialized.id, result: { hostCapabilities: {} } });
        const sdk = (child as unknown as { mausApp: { dashboard: { read(request: object): Promise<unknown> } } }).mausApp;
        const pending = sdk.dashboard.read(selected);
        await vi.waitFor(() => expect(sent.some((message) => message.type === "dashboard-read")).toBe(true));
        const emitted = sent.find((message) => message.type === "dashboard-read")!;
        send(view, { ...emitted, id: "invalid", selection: { resource: "activity", agentId, occupantId, before } });
        send(view, { ...emitted, id: "redirect", selection: { ...selected, expectedRevision: 999 } });
        expect(fixture.api).not.toHaveBeenCalled();
        send(view, emitted);
        await vi.waitFor(() => {
          const response = posted.mock.calls.find(([value]) => (value as { id?: string }).id === emitted.id)?.[0];
          expect(response).toMatchObject({ result: { resource: "activity", snapshot } });
          reply(response);
        });
        await expect(pending).resolves.toMatchObject({ snapshot });
        expect(fixture.api).toHaveBeenCalledWith(`/api/mini-apps/${published.app.id}/dashboard`,
          expect.objectContaining({ body: JSON.stringify({ ...selected, expectedRevision: state.revision }) }));
        expect(readActivity).toHaveBeenCalledWith(agentId, { occupantId, before });
        expect(readTeams).toHaveBeenCalledTimes(2);
        readTeams.mockResolvedValueOnce(teams).mockResolvedValueOnce({ ...teams,
          teams: [{ ...teams.teams[0]!, agents: [{ ...member, occupantId: "o0000000000000000" }] }] });
        send(view, { ...emitted, id: "changed" });
        await vi.waitFor(() => expect(posted.mock.calls.find(([value]) => (value as { id?: string }).id === "changed")?.[0])
          .toMatchObject({ error: "The Agent Team session changed while its details were being read." }));
      } finally { mount.retire(); }
    } finally {
      await child.happyDOM.abort();
      db.close();
      await removeTempDir(root);
    }
  });

  it("exposes only the selected dashboard resource to the HTML SDK and binds the installed app revision in the host", async () => {
    const doc = miniAppFrameDocument(teamDocument, false);
    const child = new HappyWindow({ settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
    const sent: Array<Record<string, unknown>> = [];
    const parent = { postMessage: (message: Record<string, unknown>) => sent.push(message) };
    Object.defineProperty(child, "parent", { value: parent });
    child.eval(/<script>([\s\S]*?)<\/script>/.exec(doc.srcdoc)![1]!);
    const initialized = sent.find((message) => message.method === "ui/initialize")!;
    child.dispatchEvent(new child.MessageEvent("message", { source: parent as unknown as HappyWindow,
      data: { jsonrpc: "2.0", id: initialized.id, result: { hostCapabilities: {} } } }));
    const sdk = (child as unknown as { mausApp: { dashboard: { read(request: object): Promise<unknown> } } }).mausApp;
    const pending = sdk.dashboard.read({ resource: "configuration", agentId: "w6:p1", occupantId: "o1234567890abcdef" });
    await vi.waitFor(() => expect(sent.some((message) => message.type === "dashboard-read")).toBe(true));
    const emitted = sent.find((message) => message.type === "dashboard-read")!;
    expect(emitted).toMatchObject({ selection: { resource: "configuration", agentId: "w6:p1", occupantId: "o1234567890abcdef" } });
    expect(JSON.stringify(emitted)).not.toContain("expectedRevision");
    child.dispatchEvent(new child.MessageEvent("message", { source: parent as unknown as HappyWindow,
      data: { mausMiniApp: 1, type: "dashboard-result", id: emitted.id,
        result: { appId: app.id, revision: 3, resource: "configuration", snapshot: { status: "ready" } } } }));
    await expect(pending).resolves.toMatchObject({ resource: "configuration" });
    await child.happyDOM.abort();

    const selected = { resource: "configuration", agentId: "wA:p3", occupantId: "o1234567890abcdef" };
    const answer = { appId: app.id, revision: 3, resource: "configuration", snapshot: { agentId: "wA:p3", occupantId: selected.occupantId } };
    fixture.api.mockResolvedValue(answer);
    const mount = mountMiniAppFrame({ container, document: teamDocument, state: { ...state, data: [] }, onRevoked: vi.fn() });
    const view = mount.iframe.contentWindow!;
    const posted = vi.spyOn(view, "postMessage");
    send(window, { mausMiniApp: 1, type: "dashboard-read", id: "foreign", selection: selected });
    send(view, { mausMiniApp: 1, type: "dashboard-read", id: "spoof", selection: { ...selected, expectedRevision: 999 } });
    expect(fixture.api).not.toHaveBeenCalled();
    send(view, { mausMiniApp: 1, type: "dashboard-read", id: "good", selection: selected });
    await vi.waitFor(() => expect(posted.mock.calls.find(([value]) => (value as { id?: string }).id === "good")?.[0])
      .toMatchObject({ result: answer }));
    expect(fixture.api).toHaveBeenCalledWith(`/api/mini-apps/${app.id}/dashboard`, expect.objectContaining({
      method: "POST", body: JSON.stringify({ ...selected, expectedRevision: 3 }),
    }));
    const rulesSelection = { resource: "team-rules", teamId: "wA" };
    send(view, { mausMiniApp: 1, type: "dashboard-read", id: "rules-wa", selection: rulesSelection });
    await vi.waitFor(() => expect(fixture.api).toHaveBeenCalledWith(`/api/mini-apps/${app.id}/dashboard`, expect.objectContaining({
      method: "POST", body: JSON.stringify({ ...rulesSelection, expectedRevision: 3 }),
    })));
    mount.retire();
    const old = { ...teamDocument, app: { ...teamDocument.app, dashboard: { ...teamDocument.app.dashboard!,
      renderer: "native" as const, htmlRole: "fallback-only" as const, resources: ["teams", "activity"] as const } } } as MiniAppDocument;
    const fallback = mountMiniAppFrame({ container, document: old, state: { ...state, data: [] }, onRevoked: vi.fn() });
    send(fallback.iframe.contentWindow!, { mausMiniApp: 1, type: "dashboard-read", id: "blocked", selection: selected });
    expect(fixture.api).toHaveBeenCalledTimes(2);
    fallback.retire();
  });
  it("uses only the current owner Activities frame to read the existing usage resource", async () => {
    vi.spyOn(container, "clientWidth", "get").mockReturnValue(400);
    vi.spyOn(container, "clientHeight", "get").mockReturnValue(720);
    vi.spyOn(container.ownerDocument, "visibilityState", "get").mockReturnValue("visible");
    const revoked = vi.fn(), changed = vi.fn();
    const snapshot = { status: "unavailable", asOf: null, timeZone: "Asia/Shanghai", sourceCoverage: null,
      prSourceCoverage: null, prCoverage: null, windows: null, trend: [] };
    const result = { appId: app.id, revision: 3, resource: "usage", snapshot };
    fixture.api.mockResolvedValue(result);
    const mount = mountMiniAppFrame({ container, document: usageDocument, state: usageState, onRevoked: revoked, onChanged: changed });
    const view = mount.iframe.contentWindow!;
    const posted = vi.spyOn(view, "postMessage");
    const request = { mausMiniApp: 1, type: "dashboard-read", id: "fixture-usage", selection: { resource: "usage" } };
    const initialize = (view: Window) => send(view, { jsonrpc: "2.0", method: "ui/notifications/initialized" });
    try {
      send(view, request);
      expect(fixture.api).not.toHaveBeenCalled();
      initialize(view);
      send(window, request);
      send(view, { ...request, selection: { resource: "usage", expectedRevision: 3 } });
      send(view, { ...request, selection: { resource: "usage", appId: app.id } });
      send(view, { ...request, selection: { resource: "teams" } });
      expect(fixture.api).not.toHaveBeenCalled();
      send(view, request);
      await vi.waitFor(() => expect(posted).toHaveBeenCalledWith(
        { mausMiniApp: 1, type: "dashboard-result", id: request.id, result }, "*"));
      expect(fixture.api).toHaveBeenCalledWith("/api/mini-apps/app_demo/dashboard",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ resource: "usage", expectedRevision: 3 }) }));
      fixture.api.mockRejectedValueOnce(new ApiError("Outdated", 409));
      send(view, request);
      await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
      fixture.api.mockRejectedValueOnce(new ApiError("Denied", 403));
      send(view, request);
      await vi.waitFor(() => expect(revoked).toHaveBeenCalledOnce());

      mount.update({ ...usageState, appId: "another" });
      send(view, request);
      mount.update({ ...usageState, revision: 4 });
      send(view, request);
      mount.update({ ...usageState, templateVersion: 2 });
      send(view, request);
      expect(fixture.api).toHaveBeenCalledTimes(3);
    } finally { mount.retire(); }

    for (const denied of [document, teamDocument, { ...usageDocument, app: { ...usageDocument.app, dashboard: null } },
      { ...usageDocument, bindings: document.bindings }]) {
      const wrong = mountMiniAppFrame({ container, document: denied, state: usageState, onRevoked: vi.fn() });
      initialize(wrong.iframe.contentWindow!);
      send(wrong.iframe.contentWindow!, request);
      wrong.retire();
    }
    expect(fixture.api).toHaveBeenCalledTimes(3);
  });

  it("cancels a pending Activities read when the owner window hides and never replies with that snapshot", async () => {
    vi.spyOn(container, "clientWidth", "get").mockReturnValue(400);
    vi.spyOn(container, "clientHeight", "get").mockReturnValue(720);
    const visibility = vi.spyOn(container.ownerDocument, "visibilityState", "get").mockReturnValue("visible");
    let resolve!: (value: unknown) => void;
    fixture.api.mockImplementation(() => new Promise((done) => { resolve = done; }));
    const mount = mountMiniAppFrame({ container, document: usageDocument, state: usageState, onRevoked: vi.fn() });
    const view = mount.iframe.contentWindow!;
    const posted = vi.spyOn(view, "postMessage");
    try {
      send(view, { jsonrpc: "2.0", method: "ui/notifications/initialized" });
      send(view, { mausMiniApp: 1, type: "dashboard-read", id: "pending", selection: { resource: "usage" } });
      const signal = fixture.api.mock.calls[0]?.[1].signal as AbortSignal;
      visibility.mockReturnValue("hidden");
      container.ownerDocument.dispatchEvent(new Event("visibilitychange"));
      expect(signal.aborted).toBe(true);
      resolve({ appId: app.id, revision: 3, resource: "usage", snapshot: { status: "ready" } });
      await Promise.resolve();
      expect(posted).toHaveBeenCalledWith(
        { mausMiniApp: 1, type: "dashboard-result", id: "pending", error: "This Activities frame is hidden." }, "*");
      expect(posted.mock.calls.some(([message]) => (message as { id?: string; result?: unknown }).id === "pending"
        && (message as { result?: unknown }).result)).toBe(false);
      send(view, { mausMiniApp: 1, type: "dashboard-read", id: "hidden", selection: { resource: "usage" } });
      expect(fixture.api).toHaveBeenCalledTimes(1);
    } finally { mount.retire(); }
  });

  it("starts with an opaque document and no generic app capability", () => {
    const doc = miniAppFrameDocument(document, false);
    expect(doc.srcdoc).toMatch(/^<!DOCTYPE html><meta http-equiv="Content-Security-Policy"/);
    expect(doc.srcdoc).toContain("window, \"mausApp\"");
    expect(doc.srcdoc).not.toContain("window.mausbot");
    expect(doc.csp).toBe(MINI_APP_CSP);
    expect(doc.csp).toContain("connect-src 'none'");
    expect(doc.can).toEqual({ serverTools: false, serverResources: false, message: false, openLinks: false, modelContext: false });
    expect(doc.network).toEqual({ connect: [], resources: [] });
    const mount = mountMiniAppFrame({ container, document, state, onRevoked: vi.fn() });
    expect(mount.iframe.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(mount.iframe.hasAttribute("allowfullscreen")).toBe(true);
    expect(mount.iframe.getAttribute("allow")).toBe("fullscreen");
    mount.retire();
  });

  it("offers openSource to active built-in reports, html team dashboard, and custom local Mini Apps when desktop opener is available", async () => {
    const report = { ...document, app: { ...app, shippedTemplateKind: "x_ai_digest" as const } };
    const reportDoc = miniAppFrameDocument(report, true);
    const customDoc = miniAppFrameDocument(document, true);
    const hongguoDocument: MiniAppDocument = { ...document, app: { ...app, slug: "hongguo", nativeIdentity: "hongguo", nativeKind: "hongguo" }, bindings: [] };
    expect(reportDoc.can.openLinks).toBe(true);
    expect(miniAppFrameDocument(report, false).can.openLinks).toBe(false);
    expect(miniAppFrameDocument({ ...report, app: { ...report.app, status: "archived" } }, true).can.openLinks).toBe(false);
    expect(miniAppFrameDocument({ ...report, app: { ...report.app, shippedTemplateKind: "bookkeeping" } }, true).can.openLinks).toBe(false);
    expect(miniAppFrameDocument({ ...report, app: { ...report.app, shippedTemplateKind: "mojo" } }, true).can.openLinks).toBe(false);
    expect(miniAppFrameDocument(usageDocument, true).can.openLinks).toBe(false);
    expect(miniAppFrameDocument(hongguoDocument, true).can.openLinks).toBe(false);
    expect(miniAppFrameDocument(teamDocument, true).can.openLinks).toBe(true);
    expect(miniAppFrameDocument(teamDocument, false).can.openLinks).toBe(false);
    expect(miniAppFrameDocument({ ...teamDocument, app: { ...teamDocument.app, status: "archived" } }, true).can.openLinks).toBe(false);
    expect(miniAppFrameDocument({ ...teamDocument, app: { ...teamDocument.app, dashboard: null } }, true).can.openLinks).toBe(false);
    expect(customDoc.can.openLinks).toBe(true);
    expect(miniAppFrameDocument(document, false).can.openLinks).toBe(false);
    expect(miniAppFrameDocument({ ...document, app: { ...app, status: "archived" } }, true).can.openLinks).toBe(false);
    for (const [doc, allowed] of [[reportDoc, true], [customDoc, true], [miniAppFrameDocument(document, false), false]] as const) {
      const view = new HappyWindow({ settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
      const sent: Array<Record<string, unknown>> = [];
      const parent = { postMessage: (message: Record<string, unknown>) => sent.push(message) };
      Object.defineProperty(view, "parent", { value: parent });
      const script = /<script>([\s\S]*?)<\/script>/.exec(doc.srcdoc)?.[1];
      expect(script).toBeTruthy();
      view.eval(script!);
      const sdk = (view as unknown as { mausApp: { openSource?: (url: string) => Promise<void> } }).mausApp;
      expect(typeof sdk.openSource).toBe("undefined");
      const initialize = sent.find((message) => message.method === "ui/initialize")!;
      view.dispatchEvent(new view.MessageEvent("message", { source: parent as unknown as HappyWindow,
        data: { jsonrpc: "2.0", id: initialize.id, result: { hostCapabilities: allowed ? { openLinks: {} } : {} } } }));
      await Promise.resolve();
      expect(typeof sdk.openSource).toBe(allowed ? "function" : "undefined");
      if (allowed) {
        const opening = sdk.openSource!("https://example.com/report");
        await vi.waitFor(() => expect(sent.some((message) => message.method === "ui/open-link")).toBe(true));
        const request = sent.find((message) => message.method === "ui/open-link")!;
        expect(request.params).toEqual({ url: "https://example.com/report" });
        view.dispatchEvent(new view.MessageEvent("message", { source: parent as unknown as HappyWindow,
          data: { jsonrpc: "2.0", id: request.id, result: {} } }));
        await expect(opening).resolves.toBeUndefined();
      }
      await view.happyDOM.abort();
    }
    const fallback = mountMiniAppFrame({ container, document: report, state, onRevoked: vi.fn() });
    const frame = fallback.iframe.contentWindow!;
    const posted = vi.spyOn(frame, "postMessage");
    send(frame, { jsonrpc: "2.0", id: "init", method: "ui/initialize", params: {} });
    const answer = posted.mock.calls.find(([message]) => (message as { id?: string }).id === "init")?.[0] as
      { result: { hostCapabilities: { openLinks?: object } } };
    expect(answer.result.hostCapabilities.openLinks).toBeUndefined();
    fallback.retire();
  });

  it("sends only declared named reads with the host's app and Data revisions", async () => {
    const mount = mountMiniAppFrame({ container, document, state, onRevoked: vi.fn() });
    const view = mount.iframe.contentWindow!;
    const posted = vi.spyOn(view, "postMessage");
    send(window, { mausMiniApp: 1, type: "query", id: "foreign", queryId: "summary", parameters: {} });
    send(view, { mausMiniApp: 1, type: "query", id: "bad", queryId: "tools/call", parameters: {} });
    send(view, { mausMiniApp: 1, type: "query", id: "extra", queryId: "summary", parameters: { path: "/private" } });
    expect(fixture.api).not.toHaveBeenCalled();
    send(view, { mausMiniApp: 1, type: "query", id: "good", queryId: "summary", parameters: { currency: "CNY" } });
    await vi.waitFor(() => expect(posted.mock.calls.some(([answer]) => (answer as { id?: string }).id === "good")).toBe(true));
    expect(fixture.api).toHaveBeenCalledWith("/api/mini-apps/app_demo/query", expect.objectContaining({
      method: "POST", body: JSON.stringify({ queryId: "summary", parameters: { currency: "CNY" }, expectedRevision: 3, expectedDataRevision: 7 }),
    }));
    expect(posted.mock.calls.find(([answer]) => (answer as { id?: string }).id === "good")?.[0]).toMatchObject({ result: page });
    mount.retire();
  });

  it("opens a report source only through an engaged guarded desktop frame", async () => {
    const openExternal = vi.fn(async () => true);
    vi.stubGlobal("ogb", { platform: "darwin", app: { version: "fixture", ownPage: true, blocksOpaqueFrameNavigation: true }, openExternal });
    const focused = vi.spyOn(window.document, "hasFocus").mockReturnValue(true);
    const report = { ...document, app: { ...app, shippedTemplateKind: "github_activity" as const } };
    const mount = mountMiniAppFrame({ container, document: report, state, onRevoked: vi.fn() });
    const view = mount.iframe.contentWindow!;
    const posted = vi.spyOn(view, "postMessage");
    send(view, { jsonrpc: "2.0", id: "init", method: "ui/initialize", params: {} });
    expect(posted.mock.calls.find(([message]) => (message as { id?: string }).id === "init")?.[0])
      .toMatchObject({ result: { hostCapabilities: { openLinks: {} } } });
    send(view, { jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
    send(view, { jsonrpc: "2.0", id: "early", method: "ui/open-link", params: { url: "https://example.com/report" } });
    await vi.waitFor(() => expect(posted.mock.calls.some(([message]) => (message as { id?: string }).id === "early")).toBe(true));
    expect(openExternal).not.toHaveBeenCalled();
    mount.iframe.dispatchEvent(new Event("pointerenter"));
    mount.iframe.focus();
    await new Promise((resolve) => setTimeout(resolve, 0));
    send(view, { jsonrpc: "2.0", id: "invalid", method: "ui/open-link", params: { url: "https://user:pass@example.com/report" } });
    await vi.waitFor(() => expect(posted.mock.calls.some(([message]) => (message as { id?: string }).id === "invalid")).toBe(true));
    expect(posted.mock.calls.find(([message]) => (message as { id?: string }).id === "invalid")?.[0])
      .toMatchObject({ error: { message: expect.stringContaining("Only http and https") } });
    expect(openExternal).not.toHaveBeenCalled();
    send(view, { jsonrpc: "2.0", id: "good", method: "ui/open-link", params: { url: "https://example.com/report" } });
    await vi.waitFor(() => expect(openExternal).toHaveBeenCalledWith("https://example.com/report"));
    await vi.waitFor(() => expect(posted.mock.calls.find(([message]) => (message as { id?: string }).id === "good")?.[0]).toMatchObject({ result: {} }));
    send(view, { jsonrpc: "2.0", id: "rate", method: "ui/open-link", params: { url: "https://example.com/again" } });
    await vi.waitFor(() => expect(posted.mock.calls.some(([message]) => (message as { id?: string }).id === "rate")).toBe(true));
    expect(posted.mock.calls.find(([message]) => (message as { id?: string }).id === "rate")?.[0])
      .toMatchObject({ error: { message: expect.stringContaining("Too many links") } });
    expect(openExternal).toHaveBeenCalledTimes(1);
    mount.retire();
    focused.mockRestore();
  });

  it("opens only engaged https links for active custom local Mini Apps", async () => {
    const openExternal = vi.fn(async () => true);
    vi.stubGlobal("ogb", { platform: "darwin", app: { version: "fixture", ownPage: true, blocksOpaqueFrameNavigation: true }, openExternal });
    const focused = vi.spyOn(window.document, "hasFocus").mockReturnValue(true);
    const customApp = { ...app, slug: "work-threads-tracker", title: "Work messages" };
    const customDocument: MiniAppDocument = { ...document, app: customApp };
    const mount = mountMiniAppFrame({ container, document: customDocument, state, onRevoked: vi.fn() });
    const view = mount.iframe.contentWindow!;
    const posted = vi.spyOn(view, "postMessage");
    try {
      send(view, { jsonrpc: "2.0", id: "init", method: "ui/initialize", params: {} });
      expect(posted.mock.calls.find(([message]) => (message as { id?: string }).id === "init")?.[0])
        .toMatchObject({ result: { hostCapabilities: { openLinks: {} } } });
      send(view, { jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });

      send(view, { jsonrpc: "2.0", id: "early", method: "ui/open-link", params: { url: "https://example.com/thread" } });
      await vi.waitFor(() => expect(posted.mock.calls.some(([message]) => (message as { id?: string }).id === "early")).toBe(true));
      expect(posted.mock.calls.find(([message]) => (message as { id?: string }).id === "early")?.[0])
        .toMatchObject({ error: { message: expect.stringContaining("clicks in the app") } });
      expect(openExternal).not.toHaveBeenCalled();

      mount.iframe.dispatchEvent(new Event("pointerenter"));
      mount.iframe.focus();
      await new Promise((resolve) => setTimeout(resolve, 0));

      send(view, { jsonrpc: "2.0", id: "js", method: "ui/open-link", params: { url: "javascript:alert(1)" } });
      await vi.waitFor(() => expect(posted.mock.calls.some(([message]) => (message as { id?: string }).id === "js")).toBe(true));
      expect(posted.mock.calls.find(([message]) => (message as { id?: string }).id === "js")?.[0])
        .toMatchObject({ error: { message: expect.stringContaining("Only http and https") } });

      send(view, { jsonrpc: "2.0", id: "ftp", method: "ui/open-link", params: { url: "ftp://example.com/thread" } });
      await vi.waitFor(() => expect(posted.mock.calls.some(([message]) => (message as { id?: string }).id === "ftp")).toBe(true));
      expect(posted.mock.calls.find(([message]) => (message as { id?: string }).id === "ftp")?.[0])
        .toMatchObject({ error: { message: expect.stringContaining("Only http and https") } });
      expect(openExternal).not.toHaveBeenCalled();

      send(view, { jsonrpc: "2.0", id: "https", method: "ui/open-link", params: { url: "https://example.com/thread" } });
      await vi.waitFor(() => expect(openExternal).toHaveBeenCalledWith("https://example.com/thread"));
      await vi.waitFor(() => expect(posted.mock.calls.find(([message]) => (message as { id?: string }).id === "https")?.[0]).toMatchObject({ result: {} }));
    } finally {
      mount.retire();
    }

    const httpMount = mountMiniAppFrame({ container, document: customDocument, state, onRevoked: vi.fn() });
    const httpView = httpMount.iframe.contentWindow!;
    const httpPosted = vi.spyOn(httpView, "postMessage");
    try {
      send(httpView, { jsonrpc: "2.0", id: "init", method: "ui/initialize", params: {} });
      send(httpView, { jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
      httpMount.iframe.dispatchEvent(new Event("pointerenter"));
      httpMount.iframe.focus();
      await new Promise((resolve) => setTimeout(resolve, 0));
      send(httpView, { jsonrpc: "2.0", id: "http", method: "ui/open-link", params: { url: "http://example.com/thread" } });
      await vi.waitFor(() => expect(httpPosted.mock.calls.some(([message]) => (message as { id?: string }).id === "http")).toBe(true));
      expect(httpPosted.mock.calls.find(([message]) => (message as { id?: string }).id === "http")?.[0])
        .toMatchObject({ error: { message: "Only HTTPS links can be opened from this Mini App." } });
      expect(openExternal).toHaveBeenCalledTimes(1);
    } finally {
      httpMount.retire();
      focused.mockRestore();
    }

    const archivedMount = mountMiniAppFrame({ container, document: customDocument, state: { ...state, status: "archived" }, onRevoked: vi.fn() });
    const archivedView = archivedMount.iframe.contentWindow!;
    const archivedPosted = vi.spyOn(archivedView, "postMessage");
    try {
      send(archivedView, { jsonrpc: "2.0", id: "init", method: "ui/initialize", params: {} });
      send(archivedView, { jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
      archivedMount.iframe.dispatchEvent(new Event("pointerenter"));
      archivedMount.iframe.focus();
      await new Promise((resolve) => setTimeout(resolve, 0));
      send(archivedView, { jsonrpc: "2.0", id: "archived", method: "ui/open-link", params: { url: "https://example.com/thread" } });
      await vi.waitFor(() => expect(archivedPosted.mock.calls.find(([message]) => (message as { id?: string }).id === "archived")?.[0])
        .toMatchObject({ error: { message: expect.stringContaining("unavailable") } }));
      expect(openExternal).toHaveBeenCalledTimes(1);
    } finally {
      archivedMount.retire();
    }
  });

  it("keeps an archived report from opening a source even after frame engagement", async () => {
    const openExternal = vi.fn(async () => true);
    vi.stubGlobal("ogb", { platform: "darwin", app: { version: "fixture", ownPage: true, blocksOpaqueFrameNavigation: true }, openExternal });
    vi.spyOn(window.document, "hasFocus").mockReturnValue(true);
    const report = { ...document, app: { ...app, shippedTemplateKind: "x_ai_digest" as const } };
    const mount = mountMiniAppFrame({ container, document: report, state: { ...state, status: "archived" }, onRevoked: vi.fn() });
    const view = mount.iframe.contentWindow!;
    const posted = vi.spyOn(view, "postMessage");
    send(view, { jsonrpc: "2.0", id: "init", method: "ui/initialize", params: {} });
    send(view, { jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
    mount.iframe.dispatchEvent(new Event("pointerenter"));
    mount.iframe.focus();
    await new Promise((resolve) => setTimeout(resolve, 0));
    send(view, { jsonrpc: "2.0", id: "archived", method: "ui/open-link", params: { url: "https://example.com/report" } });
    await vi.waitFor(() => expect(posted.mock.calls.find(([message]) => (message as { id?: string }).id === "archived")?.[0])
      .toMatchObject({ error: { message: expect.stringContaining("unavailable") } }));
    expect(openExternal).not.toHaveBeenCalled();
    mount.retire();
  });

  it("invalidates an old read and rejects an old Data revision after a state change", async () => {
    let resolve!: (value: MiniAppQueryResult) => void;
    fixture.api.mockImplementationOnce(() => new Promise<MiniAppQueryResult>((done) => { resolve = done; })).mockResolvedValue(page);
    const mount = mountMiniAppFrame({ container, document, state, onRevoked: vi.fn() });
    const view = mount.iframe.contentWindow!;
    const posted = vi.spyOn(view, "postMessage");
    send(view, { mausMiniApp: 1, type: "query", id: "old", queryId: "summary", parameters: {} });
    await vi.waitFor(() => expect(fixture.api).toHaveBeenCalledTimes(1));
    mount.update({ ...state, revision: 4, data: [{ datasetId: "dataset_demo", revision: 8 }] });
    expect(posted.mock.calls.some(([answer]) => (answer as { type?: string }).type === "data-changed")).toBe(true);
    expect(posted.mock.calls.find(([answer]) => (answer as { id?: string }).id === "old")?.[0]).toMatchObject({ error: expect.stringContaining("Data changed") });
    send(view, { mausMiniApp: 1, type: "query", id: "stale", queryId: "summary", parameters: {}, options: { expectedDataRevision: 7 } });
    expect(fixture.api).toHaveBeenCalledTimes(1);
    expect(posted.mock.calls.find(([answer]) => (answer as { id?: string }).id === "stale")?.[0]).toMatchObject({ error: expect.stringContaining("Data changed") });
    resolve(page);
    await Promise.resolve();
    expect(posted.mock.calls.filter(([answer]) => (answer as { id?: string }).id === "old" && (answer as { result?: unknown }).result)).toHaveLength(0);
    mount.retire();
  });

  it("settles pending reads on teardown and refuses data from an archived mount", async () => {
    let resolve!: (value: MiniAppQueryResult) => void;
    fixture.api.mockImplementationOnce(() => new Promise<MiniAppQueryResult>((done) => { resolve = done; }));
    const mount = mountMiniAppFrame({ container, document, state, onRevoked: vi.fn() });
    const view = mount.iframe.contentWindow!;
    const posted = vi.spyOn(view, "postMessage");
    send(view, { mausMiniApp: 1, type: "query", id: "pending", queryId: "summary", parameters: {} });
    await vi.waitFor(() => expect(fixture.api).toHaveBeenCalledTimes(1));
    mount.retire();
    expect(posted.mock.calls.find(([answer]) => (answer as { id?: string }).id === "pending")?.[0]).toMatchObject({ error: "This app was closed." });
    resolve(page);
    await Promise.resolve();
    expect(posted.mock.calls.filter(([answer]) => (answer as { id?: string }).id === "pending" && (answer as { result?: unknown }).result)).toHaveLength(0);

    const archived = mountMiniAppFrame({ container, document, state: { ...state, status: "archived" }, onRevoked: vi.fn() });
    const archivedView = archived.iframe.contentWindow!;
    const reads = fixture.api.mock.calls.length;
    send(archivedView, { mausMiniApp: 1, type: "query", id: "archived", queryId: "summary", parameters: {} });
    expect(fixture.api).toHaveBeenCalledTimes(reads);
    archived.retire();
  });

  it("refuses an unguarded browser before creating a frame or sending a query", () => {
    vi.stubGlobal("ogb", undefined);
    expect(() => mountMiniAppFrame({ container, document, state, onRevoked: vi.fn() })).toThrow(/guarded desktop window/);
    expect(container.querySelector("iframe")).toBeNull();
    expect(fixture.api).not.toHaveBeenCalled();
  });

  it("exposes selection sync and readMedia only on the eligible github-activity app and revokes blob URLs on teardown", async () => {
    const githubApp = {
      ...app,
      id: "0643df6c-24ea-4076-87b6-572d3637a4d9",
      slug: "github-activity",
      shippedTemplateKind: "github_activity" as const,
    };
    const githubDoc: MiniAppDocument = { ...document, app: githubApp };

    // 1. Non-github-activity app does NOT receive setSelection / onSelectionChanged / readMedia.
    const plainChild = new HappyWindow({ settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
    const plainSent: Array<Record<string, unknown>> = [];
    Object.defineProperty(plainChild, "parent", { value: { postMessage: (m: Record<string, unknown>) => plainSent.push(m) } });
    plainChild.eval(/<script>([\s\S]*?)<\/script>/.exec(miniAppFrameDocument(document, false).srcdoc)![1]!);
    const plainSdk = (plainChild as unknown as { mausApp: Record<string, unknown> }).mausApp;
    expect(plainSdk.setSelection).toBeUndefined();
    expect(plainSdk.onSelectionChanged).toBeUndefined();
    expect(plainSdk.readMedia).toBeUndefined();
    await plainChild.happyDOM.abort();

    // 2. Eligible github-activity app receives SDK methods, handles host-selection, and creates/revokes blob URLs.
    const ghChild = new HappyWindow({ settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
    const ghSent: Array<Record<string, unknown>> = [];
    const ghParent = { postMessage: (m: Record<string, unknown>) => ghSent.push(m) };
    Object.defineProperty(ghChild, "parent", { value: ghParent });
    const createObjUrl = vi.spyOn(ghChild.URL, "createObjectURL").mockReturnValue("blob:null/gh-media-1");
    const revokeObjUrl = vi.spyOn(ghChild.URL, "revokeObjectURL").mockImplementation(() => {});
    ghChild.eval(/<script>([\s\S]*?)<\/script>/.exec(miniAppFrameDocument(githubDoc, true).srcdoc)![1]!);
    const init = ghSent.find((m) => m.method === "ui/initialize")!;
    ghChild.dispatchEvent(new ghChild.MessageEvent("message", { source: ghParent as unknown as HappyWindow,
      data: { jsonrpc: "2.0", id: init.id, result: { hostCapabilities: { openLinks: {} } } } }));
    await Promise.resolve();
    const ghSdk = (ghChild as unknown as {
      mausApp: {
        setSelection(s: { editionKey: string | null; repo: string | null }): Promise<void>;
        onSelectionChanged(fn: (s: { editionKey: string | null; repo: string | null }) => void): () => void;
        readMedia(input: { url: string; sha256: string }): Promise<{ blobUrl: string; mimeType: string; sha256: string }>;
      };
    }).mausApp;
    const seenSelections: Array<{ editionKey: string | null; repo: string | null }> = [];
    ghSdk.onSelectionChanged((sel) => seenSelections.push(sel));
    ghChild.dispatchEvent(new ghChild.MessageEvent("message", { source: ghParent as unknown as HappyWindow,
      data: { mausMiniApp: 1, type: "host-selection", editionKey: "2026-11-20", repo: "dream-num/univer" } }));
    expect(seenSelections).toEqual([{ editionKey: "2026-11-20", repo: "dream-num/univer" }]);
    await ghSdk.setSelection({ editionKey: "2026-11-21", repo: "vuejs/core" });
    expect(ghSent.some((m) => m.type === "selection" && m.editionKey === "2026-11-21" && m.repo === "vuejs/core")).toBe(true);

    const mediaPromise = ghSdk.readMedia({ url: "https://mxhan.com/github/media/20261120/demo.png", sha256: "b".repeat(64) });
    await vi.waitFor(() => expect(ghSent.some((m) => m.type === "media-read")).toBe(true));
    const mediaReq = ghSent.find((m) => m.type === "media-read")!;
    const mediaBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer;
    ghChild.dispatchEvent(new ghChild.MessageEvent("message", { source: ghParent as unknown as HappyWindow,
      data: { mausMiniApp: 1, type: "media-result", id: mediaReq.id, mimeType: "image/png", bytes: mediaBytes, sha256: "b".repeat(64) } }));
    await expect(mediaPromise).resolves.toEqual({ blobUrl: "blob:null/gh-media-1", mimeType: "image/png", sha256: "b".repeat(64) });
    expect(createObjUrl).toHaveBeenCalledTimes(1);
    ghChild.dispatchEvent(new ghChild.Event("pagehide"));
    expect(revokeObjUrl).toHaveBeenCalledWith("blob:null/gh-media-1");
    await ghChild.happyDOM.abort();

    // 3. Host mount relays media-read through /github-activity/media and syncs selection bidirectionally.
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(pngBytes, {
      status: 200,
      headers: { "content-type": "image/png" },
    }));
    const onSelectionChange = vi.fn();
    const mount = mountMiniAppFrame({
      container,
      document: githubDoc,
      state: { ...state, appId: githubApp.id },
      onRevoked: vi.fn(),
      githubSelection: { editionKey: "2026-11-20", repo: "dream-num/univer" },
      onGithubSelectionChange: onSelectionChange,
    });
    const view = mount.iframe.contentWindow!;
    const posted = vi.spyOn(view, "postMessage");
    send(view, { jsonrpc: "2.0", id: "init-gh", method: "ui/initialize", params: {} });
    send(view, { jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
    expect(posted.mock.calls.some(([msg]) => (msg as { type?: string }).type === "host-selection"
      && (msg as { repo?: string }).repo === "dream-num/univer")).toBe(true);
    send(view, { mausMiniApp: 1, type: "selection", editionKey: "2026-11-20", repo: "anomalyco/opencode" });
    expect(onSelectionChange).toHaveBeenCalledWith({ editionKey: "2026-11-20", repo: "anomalyco/opencode" });
    send(view, { mausMiniApp: 1, type: "media-read", id: "m1", url: "https://mxhan.com/github/media/20261120/demo.png", sha256: "c".repeat(64) });
    await vi.waitFor(() => expect(posted.mock.calls.some(([msg]) => (msg as { id?: string }).id === "m1")).toBe(true));
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/mini-apps/${githubApp.id}/github-activity/media?expectedRevision=3&url=https%3A%2F%2Fmxhan.com%2Fgithub%2Fmedia%2F20261120%2Fdemo.png&sha256=${"c".repeat(64)}`,
      expect.objectContaining({ method: "GET" }),
    );
    expect(posted.mock.calls.find(([msg]) => (msg as { id?: string }).id === "m1")?.[0]).toMatchObject({
      mausMiniApp: 1, type: "media-result", id: "m1", mimeType: "image/png", sha256: "c".repeat(64),
    });
    mount.retire();
  });

  it("fails only the individual media-read on media policy 403 while still invoking onRevoked for real revocation 401/403", async () => {
    const githubDoc: MiniAppDocument = {
      ...document,
      app: {
        ...app,
        id: "0643df6c-24ea-4076-87b6-572d3637a4d9",
        slug: "github-activity",
        shippedTemplateKind: "github_activity" as const,
      },
    };
    const ghState: MiniAppState = { ...state, appId: githubDoc.app.id };
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer;
    const onRevoked = vi.fn();
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: "Redirected GitHub Activity media address is not allowed.",
        code: "github_media_policy_denied",
      }), { status: 403, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: "This Mini App has no GitHub Activity media grant.",
      }), { status: 403, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401, headers: { "content-type": "application/json" },
      }));

    const mount = mountMiniAppFrame({ container, document: githubDoc, state: ghState, onRevoked });
    const view = mount.iframe.contentWindow!;
    const posted = vi.spyOn(view, "postMessage");

    // 1. Media/DNS/redirect policy 403 fails only that single media-read and preserves frame + retry.
    send(view, { mausMiniApp: 1, type: "media-read", id: "policy-403", url: "https://mxhan.com/github/media/20261120/blocked.png", sha256: "a".repeat(64) });
    await vi.waitFor(() => expect(posted.mock.calls.some(([msg]) => (msg as { id?: string }).id === "policy-403")).toBe(true));
    expect(onRevoked).not.toHaveBeenCalled();
    expect(posted.mock.calls.find(([msg]) => (msg as { id?: string }).id === "policy-403")?.[0]).toMatchObject({
      mausMiniApp: 1, type: "media-result", id: "policy-403", error: "Redirected GitHub Activity media address is not allowed.",
    });

    // Per-item retry and subsequent reads still succeed.
    send(view, { mausMiniApp: 1, type: "media-read", id: "retry-ok", url: "https://mxhan.com/github/media/20261120/ok.png", sha256: "b".repeat(64) });
    await vi.waitFor(() => expect(posted.mock.calls.some(([msg]) => (msg as { id?: string }).id === "retry-ok")).toBe(true));
    expect(onRevoked).not.toHaveBeenCalled();
    expect(posted.mock.calls.find(([msg]) => (msg as { id?: string }).id === "retry-ok")?.[0]).toMatchObject({
      mausMiniApp: 1, type: "media-result", id: "retry-ok", mimeType: "image/png", sha256: "b".repeat(64),
    });

    // 2. Owner/App revocation 403 (no policy code) triggers onRevoked().
    send(view, { mausMiniApp: 1, type: "media-read", id: "revoked-403", url: "https://mxhan.com/github/media/20261120/revoked.png", sha256: "c".repeat(64) });
    await vi.waitFor(() => expect(posted.mock.calls.some(([msg]) => (msg as { id?: string }).id === "revoked-403")).toBe(true));
    expect(onRevoked).toHaveBeenCalledTimes(1);

    // 3. Auth 401 triggers onRevoked().
    send(view, { mausMiniApp: 1, type: "media-read", id: "auth-401", url: "https://mxhan.com/github/media/20261120/auth.png", sha256: "d".repeat(64) });
    await vi.waitFor(() => expect(posted.mock.calls.some(([msg]) => (msg as { id?: string }).id === "auth-401")).toBe(true));
    expect(onRevoked).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    mount.retire();
  });

  it("does not deliver a successful read if the native guard disappears before the response", async () => {
    let resolve!: (value: MiniAppQueryResult) => void;
    fixture.api.mockImplementationOnce(() => new Promise<MiniAppQueryResult>((done) => { resolve = done; }));
    const mount = mountMiniAppFrame({ container, document, state, onRevoked: vi.fn() });
    const view = mount.iframe.contentWindow!;
    const posted = vi.spyOn(view, "postMessage");
    send(view, { mausMiniApp: 1, type: "query", id: "guarded", queryId: "summary", parameters: {} });
    await vi.waitFor(() => expect(fixture.api).toHaveBeenCalledTimes(1));
    vi.stubGlobal("ogb", undefined);
    resolve(page);
    await vi.waitFor(() => expect(posted.mock.calls.some(([answer]) => (answer as { id?: string }).id === "guarded")).toBe(true));
    expect(posted.mock.calls.find(([answer]) => (answer as { id?: string }).id === "guarded")?.[0]).toMatchObject({ error: expect.stringContaining("guarded desktop window") });
    mount.retire();
  });

  it("binds a packaged Mojo site to the current opaque frame and retires it on revision loss", () => {
    const release = { packageId: "mashellhan.mojo", requires: ["mojo-poetry-v1"], appVersion: "1.0.0",
      sourceCommit: "a".repeat(40), tag: "mini-app/mojo/v1.0.0", htmlSha256: "b".repeat(64), htmlBytes: 12,
      queriesSha256: "c".repeat(64), queriesBytes: 2 };
    const packaged: MiniAppDocument = { ...document, app: { ...app, shippedTemplateKind: "mojo", release }, bindings: [] };
    const current = { ...state, data: [] };
    const onSiteView = vi.fn();
    const mount = mountMiniAppFrame({ container, document: packaged, state: current, onRevoked: vi.fn(), site: "mojo-poetry", onSiteView });
    try {
      Object.defineProperties(mount.iframe, { clientWidth: { value: 360 }, clientHeight: { value: 500 } });
      const source = mount.iframe.contentWindow!;
      const post = (data: unknown, origin = "null") => window.dispatchEvent(new MessageEvent("message", { source, origin, data }));
      const viewport = { x: 0, y: 30, width: 360, height: 440 };
      const show = { mausMiniApp: 1, type: "site-show", id: "mini:2", site: "mojo-poetry", viewport };
      post(show);
      post({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
      post(show, "https://example.test");
      expect(onSiteView).not.toHaveBeenCalled();
      post(show);
      expect(onSiteView).toHaveBeenLastCalledWith({ site: "mojo-poetry", viewport });
      mount.update({ ...current, revision: current.revision + 1 });
      expect(onSiteView).toHaveBeenLastCalledWith(undefined);
      post(show);
      expect(onSiteView).toHaveBeenCalledTimes(2);
    } finally { mount.retire(); }
  });

  it("supports dual report sites, media-read, and bidirectional selection sync for ai-daily while denying other custom slugs", async () => {
    const aiDailyDoc: MiniAppDocument = {
      ...document,
      app: { ...app, id: "app_ai_daily", slug: "ai-daily", title: "AI 日报" },
    };
    const aiDailyState: MiniAppState = { ...state, appId: aiDailyDoc.app.id };
    Object.defineProperties(container, { clientWidth: { value: 400 }, clientHeight: { value: 500 } });
    vi.spyOn(window.document, "visibilityState", "get").mockReturnValue("visible");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png" } }),
    );
    const onSiteView = vi.fn();
    const onGithubSelectionChange = vi.fn();
    const mount = mountMiniAppFrame({
      container,
      document: aiDailyDoc,
      state: aiDailyState,
      onRevoked: vi.fn(),
      sites: ["daily-x", "github-activity"],
      onSiteView,
      onGithubSelectionChange,
    });
    try {
      Object.defineProperties(mount.iframe, { clientWidth: { value: 400 }, clientHeight: { value: 500 } });
      const source = mount.iframe.contentWindow!;
      const posted = vi.spyOn(source, "postMessage");
      const post = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { source, origin: "null", data }));
      const viewport = { x: 0, y: 40, width: 400, height: 420 };
      post({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });

      // Switch daily-x -> github-activity after selection update
      post({ mausMiniApp: 1, type: "site-show", id: "s1", site: "daily-x", viewport, opening: 1 });
      expect(onSiteView).toHaveBeenLastCalledWith(expect.objectContaining({ site: "daily-x", opening: 1 }));
      post({ mausMiniApp: 1, type: "selection", editionKey: "2026-12-23", repo: "example/repo" });
      expect(onGithubSelectionChange).toHaveBeenLastCalledWith({ editionKey: "2026-12-23", repo: "example/repo" });
      post({ mausMiniApp: 1, type: "site-show", id: "s2", site: "github-activity", viewport, opening: 1 });
      expect(onSiteView).toHaveBeenLastCalledWith(expect.objectContaining({
        site: "github-activity",
        opening: 1,
        url: "https://mxhan.com/github/20261223/example/repo/",
      }));

      // Host selection pushes back to ai-daily frame
      mount.setGithubSelection({ editionKey: "2026-12-22", repo: "example/other" });
      expect(posted).toHaveBeenCalledWith(
        { mausMiniApp: 1, type: "host-selection", editionKey: "2026-12-22", repo: "example/other" },
        "*",
      );

      // media-read bridges through /github-activity/media
      post({ mausMiniApp: 1, type: "media-read", id: "m1", url: "https://mxhan.com/github/media/20261223/demo.png", sha256: "d".repeat(64) });
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
      expect(fetchMock.mock.calls[0]![0]).toBe(
        `/api/mini-apps/${aiDailyDoc.app.id}/github-activity/media?expectedRevision=3&url=https%3A%2F%2Fmxhan.com%2Fgithub%2Fmedia%2F20261223%2Fdemo.png&sha256=${"d".repeat(64)}`,
      );
    } finally { mount.retire(); }

    // Arbitrary custom slug must not receive managed sites or media-read
    const otherOnSiteView = vi.fn();
    const otherMount = mountMiniAppFrame({
      container,
      document,
      state,
      onRevoked: vi.fn(),
      sites: ["daily-x", "github-activity"],
      onSiteView: otherOnSiteView,
    });
    try {
      Object.defineProperties(otherMount.iframe, { clientWidth: { value: 400 }, clientHeight: { value: 500 } });
      const otherWin = otherMount.iframe.contentWindow!;
      const otherPosted = vi.spyOn(otherWin, "postMessage");
      window.dispatchEvent(new MessageEvent("message", { source: otherWin, origin: "null", data: { jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} } }));
      window.dispatchEvent(new MessageEvent("message", { source: otherWin, origin: "null", data: { mausMiniApp: 1, type: "site-show", id: "bad-site", site: "daily-x", viewport: { x: 0, y: 0, width: 200, height: 200 }, opening: 1 } }));
      window.dispatchEvent(new MessageEvent("message", { source: otherWin, origin: "null", data: { mausMiniApp: 1, type: "media-read", id: "bad-media", url: "https://mxhan.com/github/media/20261223/demo.png", sha256: "d".repeat(64) } }));
      expect(otherOnSiteView).not.toHaveBeenCalled();
      expect(otherPosted).toHaveBeenCalledWith(expect.objectContaining({ type: "media-result", id: "bad-media", error: "GitHub Activity media is unavailable." }), "*");
    } finally { otherMount.retire(); }
  });

  it("exposes window.mausApp.markReady only for active managed releases and validates runtime-ready messages", async () => {
    const release = {
      packageId: "mashellhan.demo",
      appVersion: "1.2.0",
      sourceCommit: "a".repeat(40),
      tag: "mini-app/demo/v1.2.0",
      requires: [],
      htmlSha256: "b".repeat(64),
      htmlBytes: 12,
      queriesSha256: "c".repeat(64),
      queriesBytes: 2,
    };
    const managedDoc = { ...document, app: { ...app, release } } as MiniAppDocument;

    // Unmanaged and archived docs do not expose markReady.
    for (const candidateDoc of [document, { ...managedDoc, app: { ...managedDoc.app, status: "archived" as const } }]) {
      const child = new HappyWindow({ settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
      Object.defineProperty(child, "parent", { value: { postMessage: () => {} } });
      child.eval(/<script>([\s\S]*?)<\/script>/.exec(miniAppFrameDocument(candidateDoc, false).srcdoc)![1]!);
      const sdk = (child as unknown as { mausApp: { markReady?: () => Promise<void> } }).mausApp;
      expect(sdk.markReady).toBeUndefined();
      await child.happyDOM.abort();
    }

    // Active managed doc exposes markReady, waits for initialized, and posts exact { mausMiniApp: 1, type: "runtime-ready" } once.
    const child = new HappyWindow({ settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
    const sent: Array<Record<string, unknown>> = [];
    const parent = { postMessage: (message: Record<string, unknown>) => sent.push(message) };
    Object.defineProperty(child, "parent", { value: parent });
    child.eval(/<script>([\s\S]*?)<\/script>/.exec(miniAppFrameDocument(managedDoc, false).srcdoc)![1]!);
    const sdk = (child as unknown as { mausApp: { markReady?: () => Promise<void> } }).mausApp;
    expect(typeof sdk.markReady).toBe("function");
    const firstMark = sdk.markReady!();
    const secondMark = sdk.markReady!();
    expect(sent.some((m) => m.type === "runtime-ready")).toBe(false);
    const init = sent.find((m) => m.method === "ui/initialize")!;
    child.dispatchEvent(new child.MessageEvent("message", { source: parent as unknown as HappyWindow,
      data: { jsonrpc: "2.0", id: init.id, result: { hostCapabilities: {} } } }));
    await Promise.all([firstMark, secondMark]);
    const readyIdx = sent.findIndex((m) => m.type === "runtime-ready");
    const initializedIdx = sent.findIndex((m) => m.method === "ui/notifications/initialized");
    expect(initializedIdx).toBeGreaterThanOrEqual(0);
    expect(readyIdx).toBeGreaterThan(initializedIdx);
    expect(sent.filter((m) => m.type === "runtime-ready")).toEqual([{ mausMiniApp: 1, type: "runtime-ready" }]);
    await child.happyDOM.abort();

    // Receiver binds to current frame WindowProxy, opaque origin "null", exact shape, initialized, and matching appId/revision/templateVersion.
    const onRuntimeReady = vi.fn();
    const unmanagedReady = vi.fn();
    const unmanagedMount = mountMiniAppFrame({ container, document, state, onRevoked: vi.fn(), onRuntimeReady: unmanagedReady });
    window.dispatchEvent(new MessageEvent("message", {
      source: unmanagedMount.iframe.contentWindow!,
      origin: "null",
      data: { jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} },
    }));
    window.dispatchEvent(new MessageEvent("message", {
      source: unmanagedMount.iframe.contentWindow!,
      origin: "null",
      data: { mausMiniApp: 1, type: "runtime-ready" },
    }));
    expect(unmanagedReady).not.toHaveBeenCalled();
    unmanagedMount.retire();

    const mount = mountMiniAppFrame({ container, document: managedDoc, state, onRevoked: vi.fn(), onRuntimeReady });
    const view = mount.iframe.contentWindow!;
    // Reject before initialized, wrong source, non-opaque origin, and extra keys.
    window.dispatchEvent(new MessageEvent("message", { source: view, origin: "null", data: { mausMiniApp: 1, type: "runtime-ready" } }));
    window.dispatchEvent(new MessageEvent("message", { source: view, origin: "null", data: { jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} } }));
    window.dispatchEvent(new MessageEvent("message", { source: window, origin: "null", data: { mausMiniApp: 1, type: "runtime-ready" } }));
    window.dispatchEvent(new MessageEvent("message", { source: view, origin: "https://example.com", data: { mausMiniApp: 1, type: "runtime-ready" } }));
    window.dispatchEvent(new MessageEvent("message", { source: view, origin: "null", data: { mausMiniApp: 1, type: "runtime-ready", extra: true } }));
    expect(onRuntimeReady).not.toHaveBeenCalled();

    // Reject if state revision diverged before readiness arrived.
    mount.update({ ...state, revision: 99 });
    window.dispatchEvent(new MessageEvent("message", { source: view, origin: "null", data: { mausMiniApp: 1, type: "runtime-ready" } }));
    expect(onRuntimeReady).not.toHaveBeenCalled();
    mount.retire();

    // Valid runtime-ready fires once with exact appId, revision, templateVersion, even after data-only or synchronized revision bumps.
    const validMount = mountMiniAppFrame({ container, document: managedDoc, state, onRevoked: vi.fn(), onRuntimeReady });
    const validView = validMount.iframe.contentWindow!;
    validMount.update({ ...state, data: [{ datasetId: "dataset_demo", revision: 8 }] });
    validMount.update(
      { ...state, revision: 4, data: [{ datasetId: "dataset_demo", revision: 8 }] },
      { ...managedDoc, app: { ...managedDoc.app, revision: 4 } },
    );
    window.dispatchEvent(new MessageEvent("message", { source: validView, origin: "null", data: { jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} } }));
    window.dispatchEvent(new MessageEvent("message", { source: validView, origin: "null", data: { mausMiniApp: 1, type: "runtime-ready" } }));
    window.dispatchEvent(new MessageEvent("message", { source: validView, origin: "null", data: { mausMiniApp: 1, type: "runtime-ready" } }));
    expect(onRuntimeReady).toHaveBeenCalledTimes(1);
    expect(onRuntimeReady).toHaveBeenCalledWith({ appId: app.id, revision: 4, templateVersion: state.templateVersion });
    validMount.retire();
  });

  it("exposes frozen actions capabilities, responsibleBotId fallback, bindings, and can() helper on window.mausApp.actions", async () => {
    const customDoc: MiniAppDocument = {
      ...document,
      app: {
        ...app,
        publisherBotIds: ["bot_worker"],
        responsibleBotId: null,
        capabilities: [],
      },
    };
    const child = new HappyWindow({ settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
    Object.defineProperty(child, "parent", { value: { postMessage: () => {} } });
    child.eval(/<script>([\s\S]*?)<\/script>/.exec(miniAppFrameDocument(customDoc, false).srcdoc)![1]!);
    const sdk = (child as unknown as {
      mausApp: {
        meta: {
          capabilities: string[];
          responsibleBotId: string | null;
          bindings: Array<{ id: string; datasetId: string; schema: string; table: string }>;
        };
        actions: {
          capabilities: string[];
          responsibleBotId: string | null;
          bindings: Array<{ id: string; datasetId: string; schema: string; table: string }>;
          can(kindOrCap: string, target?: string | { id?: string; bindingId?: string; datasetId?: string; bindingDatasetId?: string; table?: string }): boolean;
          invoke(action: Record<string, unknown>, requestKey?: string): Promise<unknown>;
        };
      };
    }).mausApp;
    const { actions, meta } = sdk;

    expect(Object.isFrozen(meta)).toBe(true);
    expect(meta.capabilities).toBe(actions.capabilities);
    expect(meta.responsibleBotId).toBe(actions.responsibleBotId);
    expect(meta.bindings).toBe(actions.bindings);
    expect(Object.isFrozen(actions)).toBe(true);
    expect(Object.isFrozen(actions.capabilities)).toBe(true);
    expect(Object.isFrozen(actions.bindings)).toBe(true);
    expect(Object.isFrozen(actions.bindings[0])).toBe(true);
    expect(actions.capabilities).toEqual([
      "action:dataset-write",
      "action:dataset-append",
      "action:bot-task",
      "action:routine-run",
    ]);
    expect(actions.responsibleBotId).toBe("bot_worker");
    expect(actions.bindings).toEqual([{ id: "ledger", datasetId: "dataset_demo", schema: "main", table: "entries" }]);
    expect(actions.can("update-record")).toBe(true);
    expect(actions.can("action:dataset-write")).toBe(true);
    expect(actions.can("delete-record", "dataset_demo")).toBe(true);
    expect(actions.can("delete-record", "entries")).toBe(true);
    expect(actions.can("action:dataset-write", "ledger")).toBe(true);
    expect(actions.can("update-record", { bindingId: "ledger" })).toBe(true);
    expect(actions.can("update-record", { bindingDatasetId: "dataset_demo" })).toBe(true);
    expect(actions.can("update-record", { bindingId: "missing" })).toBe(false);
    expect(actions.can("update-record", "other_table")).toBe(false);
    expect(actions.can("append-record", "entries")).toBe(true);
    expect(actions.can("append-record", "other_table")).toBe(false);
    expect(actions.can("action:dataset-append")).toBe(true);
    expect(actions.can("send-bot-message")).toBe(true);
    expect(actions.can("action:bot-task")).toBe(true);
    expect(actions.can("run-routine")).toBe(true);
    expect(actions.can("action:routine-run")).toBe(true);
    await child.happyDOM.abort();

    const noBotDoc: MiniAppDocument = {
      ...document,
      bindings: [],
      app: {
        ...app,
        publisherBotIds: [],
        responsibleBotId: null,
        capabilities: ["action:bot-task", "action:routine-run"],
      },
    };
    const noBotChild = new HappyWindow({ settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
    const sentNoBot: Array<Record<string, unknown>> = [];
    const noBotParent = { postMessage: (msg: Record<string, unknown>) => sentNoBot.push(msg) };
    Object.defineProperty(noBotChild, "parent", { value: noBotParent });
    noBotChild.eval(/<script>([\s\S]*?)<\/script>/.exec(miniAppFrameDocument(noBotDoc, false).srcdoc)![1]!);
    const noBotInit = sentNoBot.find((m) => m.method === "ui/initialize")!;
    noBotChild.dispatchEvent(new noBotChild.MessageEvent("message", {
      source: noBotParent as unknown as HappyWindow,
      data: { jsonrpc: "2.0", id: noBotInit.id, result: { hostCapabilities: {} } },
    }));
    await Promise.resolve();
    const noBotActions = (noBotChild as unknown as { mausApp: { actions: typeof actions } }).mausApp.actions;
    expect(noBotActions.responsibleBotId).toBeNull();
    expect(noBotActions.can("update-record")).toBe(false);
    expect(noBotActions.can("send-bot-message")).toBe(false);
    expect(noBotActions.can("action:bot-task")).toBe(false);
    expect(noBotActions.can("run-routine")).toBe(false);
    expect(noBotActions.can("action:routine-run")).toBe(false);

    const invoked = noBotActions.invoke({ kind: "send-bot-message", prompt: "hi" }, "req-err-1");
    await vi.waitFor(() => expect(sentNoBot.some((m) => m.type === "action-invoke")).toBe(true));
    const actionReq = sentNoBot.find((m) => m.type === "action-invoke")!;
    noBotChild.dispatchEvent(new noBotChild.MessageEvent("message", {
      source: noBotParent as unknown as HappyWindow,
      data: {
        mausMiniApp: 1,
        type: "action-result",
        id: actionReq.id,
        error: "Assign a responsible bot first.",
        code: "missing_responsible_bot",
        status: 403,
      },
    }));
    await expect(invoked).rejects.toMatchObject({
      message: "Assign a responsible bot first.",
      code: "missing_responsible_bot",
      status: 403,
    });
    await noBotChild.happyDOM.abort();
  });

  it("handles first-click action-invoke without revoking frame on policy/grant 403 and reloads iframe when grants change", async () => {
    const focused = vi.spyOn(window.document, "hasFocus").mockReturnValue(true);
    Object.defineProperties(container, { clientWidth: { value: 600, configurable: true }, clientHeight: { value: 700, configurable: true } });
    const onRevoked = vi.fn();
    const grantedApp = { ...app, responsibleBotId: "bot_worker", capabilities: ["action:dataset-write"] };
    const grantedDoc: MiniAppDocument = { ...document, app: grantedApp };
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(MiniAppFrame, {
          document: grantedDoc,
          state,
          onRevoked,
        }));
      });
      const iframe1 = container.querySelector("iframe")!;
      const frameBox = iframe1.parentElement!;
      Object.defineProperties(frameBox, { clientWidth: { value: 600, configurable: true }, clientHeight: { value: 700, configurable: true } });
      const view1 = iframe1.contentWindow!;
      const posted1 = vi.spyOn(view1, "postMessage");
      const sendOpaque = (data: unknown, origin = "null") => window.dispatchEvent(new MessageEvent("message", {
        source: view1 as unknown as MessageEventSource,
        origin,
        data,
      }));
      sendOpaque({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });

      // Simulate user's very first synchronous click into the unfocused iframe before setTimeout(0) ticks.
      iframe1.dispatchEvent(new Event("pointerenter"));
      iframe1.focus();
      iframe1.dispatchEvent(new Event("focus"));

      fixture.api
        .mockRejectedValueOnce(new ApiError("Capability denied", 403, { code: "capability_denied" }))
        .mockRejectedValueOnce(new ApiError("Missing responsible bot", 403, { code: "missing_responsible_bot" }))
        .mockRejectedValueOnce(new ApiError("Dataset not bound", 403, { code: "dataset_not_bound" }))
        .mockRejectedValueOnce(new ApiError("Session revoked", 403, { code: "action_owner_only" }))
        .mockRejectedValueOnce(new ApiError("Unauthorized", 401));

      sendOpaque({ mausMiniApp: 1, type: "action-invoke", id: "act-cap", requestKey: "req-cap-1", action: { kind: "append-record" } });
      await vi.waitFor(() => expect(posted1.mock.calls.some(([m]) => (m as { id?: string }).id === "act-cap")).toBe(true));
      expect(onRevoked).not.toHaveBeenCalled();
      expect(posted1.mock.calls.find(([m]) => (m as { id?: string }).id === "act-cap")?.[0]).toMatchObject({
        type: "action-result",
        id: "act-cap",
        error: "Capability denied",
        code: "capability_denied",
        status: 403,
      });

      sendOpaque({ mausMiniApp: 1, type: "action-invoke", id: "act-bot", requestKey: "req-bot-1", action: { kind: "run-routine" } });
      await vi.waitFor(() => expect(posted1.mock.calls.some(([m]) => (m as { id?: string }).id === "act-bot")).toBe(true));
      expect(onRevoked).not.toHaveBeenCalled();
      expect(posted1.mock.calls.find(([m]) => (m as { id?: string }).id === "act-bot")?.[0]).toMatchObject({
        type: "action-result",
        id: "act-bot",
        error: "Missing responsible bot",
        code: "missing_responsible_bot",
        status: 403,
      });

      sendOpaque({ mausMiniApp: 1, type: "action-invoke", id: "act-unbound", requestKey: "req-unbound-1", action: { kind: "update-record" } });
      await vi.waitFor(() => expect(posted1.mock.calls.some(([m]) => (m as { id?: string }).id === "act-unbound")).toBe(true));
      expect(onRevoked).not.toHaveBeenCalled();
      expect(posted1.mock.calls.find(([m]) => (m as { id?: string }).id === "act-unbound")?.[0]).toMatchObject({
        type: "action-result",
        id: "act-unbound",
        error: "Dataset not bound",
        code: "dataset_not_bound",
        status: 403,
      });

      sendOpaque({ mausMiniApp: 1, type: "action-invoke", id: "act-owner", requestKey: "req-owner-1", action: { kind: "append-record" } });
      await vi.waitFor(() => expect(onRevoked).toHaveBeenCalledTimes(1));

      sendOpaque({ mausMiniApp: 1, type: "action-invoke", id: "act-401", requestKey: "req-401-1", action: { kind: "append-record" } });
      await vi.waitFor(() => expect(onRevoked).toHaveBeenCalledTimes(2));

      // Grant update with identical templateVersion/html still rebuilds iframe with new actions metadata.
      const updatedDoc: MiniAppDocument = {
        ...grantedDoc,
        app: { ...grantedApp, revision: 4, capabilities: ["action:dataset-write", "action:routine-run"] },
      };
      await act(async () => {
        root.render(createElement(MiniAppFrame, {
          document: updatedDoc,
          state: { ...state, revision: 4 },
          onRevoked,
        }));
      });
      const iframe2 = container.querySelector("iframe")!;
      expect(iframe2).not.toBe(iframe1);
      expect(iframe2.srcdoc).toContain("action:routine-run");

      // Updating publisherBotIds while responsibleBotId is null also rebuilds iframe with the resolved fallback bot.
      const fallbackDoc: MiniAppDocument = {
        ...updatedDoc,
        app: { ...updatedDoc.app, revision: 5, responsibleBotId: null, publisherBotIds: ["bot_fallback_next"] },
      };
      await act(async () => {
        root.render(createElement(MiniAppFrame, {
          document: fallbackDoc,
          state: { ...state, revision: 5 },
          onRevoked,
        }));
      });
      const iframe3 = container.querySelector("iframe")!;
      expect(iframe3).not.toBe(iframe2);
      expect(iframe3.srcdoc).toContain("bot_fallback_next");
    } finally {
      await act(async () => root.unmount());
      focused.mockRestore();
    }
  });

  it("supports query, kv-set, action-invoke after touch engagement, usage dashboard, media-read via remoteFetch, and openLink in Remote PWA mode", async () => {
    vi.stubGlobal("ogb", undefined);
    setActivePwaAuth({
      ownerKey: "https://relay.mxhan.com::env::s1",
      relayUrl: "https://relay.mxhan.com",
      token: "omb_pwa_tok",
      deviceId: "d1",
      environmentId: "env",
      sessionId: "s1",
      serverName: "Mac",
      scopes: ["client"],
      pairedAt: 1,
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { "content-type": "image/png" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const openSpy = vi.fn(() => ({} as Window));
    vi.stubGlobal("open", openSpy);

    const pwaDoc: MiniAppDocument = {
      ...document,
      app: {
        ...app,
        id: "0643df6c-24ea-4076-87b6-572d3637a4d9",
        slug: "github-activity",
        shippedTemplateKind: "github_activity",
        publisherBotIds: ["finance-bot"],
      },
    };
    const pwaState: MiniAppState = { ...state, appId: pwaDoc.app.id };
    const mount = mountMiniAppFrame({ container, document: pwaDoc, state: pwaState, onRevoked: vi.fn() });
    const view = mount.iframe.contentWindow ?? ({ postMessage: vi.fn() } as unknown as Window);
    if (!mount.iframe.contentWindow) Object.defineProperty(mount.iframe, "contentWindow", { value: view, configurable: true });
    const posted = vi.spyOn(view, "postMessage");
    expect(mount.iframe.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(mount.iframe.hasAttribute("srcdoc")).toBe(false);
    expect(mount.iframe.getAttribute("src") ?? "").toMatch(/^\/mini-app-frame\.html#shell=/);
    const token = decodeURIComponent((mount.iframe.getAttribute("src") ?? "").split("#shell=")[1] ?? "");
    window.dispatchEvent(new MessageEvent("message", {
      source: view as unknown as MessageEventSource,
      origin: "null",
      data: { mausMiniAppShell: 1, type: "ready", token },
    }));
    expect(posted).toHaveBeenCalledWith({
      mausMiniAppShell: 1,
      type: "load",
      token,
      html: expect.stringContaining('"mausApp"'),
    }, "*");

    const focused = vi.spyOn(window.document, "hasFocus").mockReturnValue(true);
    Object.defineProperties(container, { clientWidth: { value: 600, configurable: true }, clientHeight: { value: 700, configurable: true } });
    try {
      // 1. query + kv-set work without window.ogb when Remote PWA auth is active
      send(view, { mausMiniApp: 1, type: "query", id: "pwa-q", queryId: "summary", parameters: {} });
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "pwa-q")).toBe(true));
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "pwa-q")?.[0]).toMatchObject({ result: page });

      fixture.api.mockResolvedValueOnce({ entries: { theme: "warm" } });
      window.dispatchEvent(new MessageEvent("message", {
        source: view as unknown as MessageEventSource,
        origin: "null",
        data: { mausMiniApp: 1, type: "kv-set", id: "pwa-kv", namespace: "prefs", entries: { theme: "warm" } },
      }));
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "pwa-kv")).toBe(true));
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "pwa-kv")?.[0]).toEqual({ mausMiniApp: 1, type: "kv-result", id: "pwa-kv" });

      // 2. action-invoke succeeds after touch engagement on mobile PWA
      window.dispatchEvent(new MessageEvent("message", { source: view as unknown as MessageEventSource, origin: "null", data: { jsonrpc: "2.0", id: "pwa-init", method: "ui/initialize", params: {} } }));
      window.dispatchEvent(new MessageEvent("message", { source: view as unknown as MessageEventSource, origin: "null", data: { jsonrpc: "2.0", method: "ui/notifications/initialized" } }));
      mount.iframe.dispatchEvent(new Event("touchstart", { bubbles: true }));
      mount.iframe.focus();
      mount.iframe.dispatchEvent(new Event("focus"));
      fixture.api.mockResolvedValueOnce({ ok: true });
      window.dispatchEvent(new MessageEvent("message", {
        source: view as unknown as MessageEventSource,
        origin: "null",
        data: { mausMiniApp: 1, type: "action-invoke", id: "pwa-act", requestKey: "req-pwa-1", action: { kind: "append-record" } },
      }));
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "pwa-act")).toBe(true));
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "pwa-act")?.[0]).toMatchObject({ type: "action-result", id: "pwa-act", result: { ok: true } });

      // 3. media-read uses remoteFetch with relay URL + Bearer token
      send(view, { mausMiniApp: 1, type: "media-read", id: "pwa-media", url: "https://mxhan.com/github/media/20261120/ok.png", sha256: "b".repeat(64) });
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "pwa-media")).toBe(true));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [mediaUrl, mediaInit] = fetchMock.mock.calls[0]!;
      expect(String(mediaUrl)).toContain("https://relay.mxhan.com/api/mini-apps/");
      expect(new Headers((mediaInit as RequestInit).headers).get("authorization")).toBe("Bearer omb_pwa_tok");

      // 4. ui/open-link opens external URLs via window.open(..., "_blank", "noopener,noreferrer")
      window.dispatchEvent(new MessageEvent("message", {
        source: view as unknown as MessageEventSource,
        origin: "null",
        data: { jsonrpc: "2.0", id: 9, method: "ui/open-link", params: { url: "https://example.com/report" } },
      }));
      await vi.waitFor(() => expect(openSpy).toHaveBeenCalledWith("https://example.com/report", "_blank", "noopener,noreferrer"));
    } finally {
      focused.mockRestore();
      mount.retire();
    }
  });

  it("logs and isolates errors from visibility listeners and media URL revocation during SDK teardown", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const child = new HappyWindow({ settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
    const sent: Array<Record<string, unknown>> = [];
    const parent = { postMessage: (message: Record<string, unknown>) => sent.push(message) };
    Object.defineProperty(child, "parent", { value: parent });
    Object.defineProperty(child, "console", { value: console });

    const ghDoc: MiniAppDocument = {
      ...document,
      app: {
        ...app,
        id: "0643df6c-24ea-4076-87b6-572d3637a4d9",
        slug: "github-activity",
        shippedTemplateKind: "github_activity",
      },
      bindings: [{
        id: "github_activity_items",
        datasetId: "dataset_gh",
        source: { schema: "main", table: "github_activity_items" },
        fields: {},
        queries: {},
      }],
    };
    const createObjUrl = vi.spyOn(child.URL, "createObjectURL").mockReturnValue("blob:null/gh-media-fail");
    const revokeObjUrl = vi.spyOn(child.URL, "revokeObjectURL").mockImplementation(() => {
      throw new Error("revoke boom");
    });

    try {
      child.eval(/<script>([\s\S]*?)<\/script>/.exec(miniAppFrameDocument(ghDoc, false).srcdoc)![1]!);
      const init = sent.find((m) => m.method === "ui/initialize")!;
      child.dispatchEvent(new child.MessageEvent("message", {
        source: parent as unknown as HappyWindow,
        data: { jsonrpc: "2.0", id: init.id, result: { hostCapabilities: {} } },
      }));
      await Promise.resolve();

      const sdk = (child as unknown as {
        mausApp: {
          readMedia(input: { url: string; sha256: string }): Promise<unknown>;
          onVisibilityChanged(listener: (info: { visible: boolean }) => void): () => void;
        };
      }).mausApp;

      const goodListener = vi.fn();
      sdk.onVisibilityChanged(() => {
        throw new Error("visibility listener boom");
      });
      sdk.onVisibilityChanged(goodListener);

      child.dispatchEvent(new child.MessageEvent("message", {
        source: parent as unknown as HappyWindow,
        data: { jsonrpc: "2.0", method: "ui/notifications/visibility-changed", params: { visible: true } },
      }));
      expect(goodListener).toHaveBeenCalledWith({ visible: true });
      expect(warnSpy).toHaveBeenCalledWith("[mausApp] Visibility listener failed:", expect.any(Error));

      const pendingMedia = sdk.readMedia({ url: "https://mxhan.com/github/media/1.png", sha256: "a".repeat(64) });
      await vi.waitFor(() => expect(sent.some((m) => m.type === "media-read")).toBe(true));
      const mediaReq = sent.find((m) => m.type === "media-read")!;
      child.dispatchEvent(new child.MessageEvent("message", {
        source: parent as unknown as HappyWindow,
        data: {
          mausMiniApp: 1,
          type: "media-result",
          id: mediaReq.id,
          bytes: new Uint8Array([1, 2, 3]).buffer,
          mimeType: "image/png",
          sha256: "a".repeat(64),
        },
      }));
      await expect(pendingMedia).resolves.toMatchObject({ blobUrl: "blob:null/gh-media-fail" });

      child.dispatchEvent(new child.MessageEvent("message", {
        source: parent as unknown as HappyWindow,
        data: { jsonrpc: "2.0", id: "teardown-1", method: "ui/resource-teardown", params: {} },
      }));
      expect(revokeObjUrl).toHaveBeenCalledWith("blob:null/gh-media-fail");
      expect(warnSpy).toHaveBeenCalledWith("[mausApp] Failed to revoke media blob URL:", expect.any(Error));
    } finally {
      createObjUrl.mockRestore();
      revokeObjUrl.mockRestore();
      await child.happyDOM.abort();
    }
  });

  it("bridges mausApp.vault read, write, and delete only for active knowledge-base apps", async () => {
    Object.defineProperties(container, { clientWidth: { value: 500 }, clientHeight: { value: 500 } });
    vi.spyOn(window.document, "visibilityState", "get").mockReturnValue("visible");
    const kbDocument: MiniAppDocument = {
      ...document,
      app: { ...app, id: "kb-app-id", slug: "knowledge-base", title: "Knowledge Base" },
      bindings: [],
    };
    const kbState: MiniAppState = { ...state, appId: "kb-app-id", data: [] };

    expect(miniAppFrameDocument(document, false).srcdoc).toContain("if (false) {\n    base.vault = Object.freeze(");
    expect(miniAppFrameDocument(kbDocument, false).srcdoc).toContain("if (true) {\n    base.vault = Object.freeze(");

    const onRevoked = vi.fn();
    const mount = mountMiniAppFrame({ container, document: kbDocument, state: kbState, onRevoked });
    const view = mount.iframe.contentWindow!;
    const posted = vi.spyOn(view, "postMessage").mockImplementation(() => {});

    try {
      const dispatch = (data: unknown, origin = "null") =>
        window.dispatchEvent(new MessageEvent("message", { source: view as unknown as MessageEventSource, origin, data }));

      dispatch({ mausMiniApp: 1, type: "vault-read", id: "v-bad-origin" }, "https://evil.invalid");
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "v-bad-origin")).toBe(true));
      expect(fixture.api).not.toHaveBeenCalled();

      fixture.api.mockResolvedValueOnce({ docs: [{ file_path: "a.md" }], meta: { doc_count: 1 } });
      dispatch({ mausMiniApp: 1, type: "vault-read", id: "v-read" });
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "v-read")).toBe(true));
      expect(fixture.api).toHaveBeenCalledWith("/api/mini-apps/kb-app-id/vault", { method: "GET", timeoutMs: 15_000 });
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "v-read")?.[0]).toEqual({
        mausMiniApp: 1,
        type: "vault-result",
        id: "v-read",
        result: { docs: [{ file_path: "a.md" }], meta: { doc_count: 1 } },
      });

      fixture.api.mockResolvedValueOnce({ docs: [{ file_path: "b.md" }], meta: { doc_count: 1 } });
      dispatch({ mausMiniApp: 1, type: "vault-write", id: "v-write", doc: { filePath: "b.md", content: "# B" } });
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "v-write")).toBe(true));
      expect(fixture.api).toHaveBeenCalledWith("/api/mini-apps/kb-app-id/vault", {
        method: "PUT",
        body: JSON.stringify({ filePath: "b.md", content: "# B" }),
        timeoutMs: 15_000,
      });

      fixture.api.mockResolvedValueOnce({ docs: [], meta: { doc_count: 0 } });
      dispatch({ mausMiniApp: 1, type: "vault-delete", id: "v-del", filePath: "b.md" });
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "v-del")).toBe(true));
      expect(fixture.api).toHaveBeenCalledWith("/api/mini-apps/kb-app-id/vault", {
        method: "DELETE",
        body: JSON.stringify({ filePath: "b.md" }),
        timeoutMs: 15_000,
      });

      fixture.api.mockRejectedValueOnce(new ApiError("Forbidden", 403));
      dispatch({ mausMiniApp: 1, type: "vault-read", id: "v-denied" });
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "v-denied")).toBe(true));
      expect(onRevoked).toHaveBeenCalledTimes(1);
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "v-denied")?.[0]).toEqual({
        mausMiniApp: 1,
        type: "vault-result",
        id: "v-denied",
        error: "Forbidden",
      });
    } finally {
      mount.retire();
    }
  });

  it("injects window.mausApp.signpost only for active signpost Mini Apps and forwards snapshot/run with structured errors", async () => {
    const signpostDoc: MiniAppDocument = {
      ...document,
      app: { ...app, id: "sp-app-id", slug: "signpost", title: "Signpost" },
      bindings: [],
    };
    const signpostState: MiniAppState = { ...state, appId: "sp-app-id", data: [] };

    expect(miniAppFrameDocument(document, false).srcdoc).toContain("if (false) {\n    base.signpost = Object.freeze(");
    expect(miniAppFrameDocument(signpostDoc, false).srcdoc).toContain("if (true) {\n    base.signpost = Object.freeze(");
    expect(miniAppFrameDocument({ ...signpostDoc, app: { ...signpostDoc.app, status: "archived" } }, false).srcdoc)
      .toContain("if (false) {\n    base.signpost = Object.freeze(");

    const onRevoked = vi.fn();
    const mount = mountMiniAppFrame({ container, document: signpostDoc, state: signpostState, onRevoked });
    const view = mount.iframe.contentWindow!;
    const posted = vi.spyOn(view, "postMessage").mockImplementation(() => {});

    try {
      const dispatch = (data: unknown, origin = "null") =>
        window.dispatchEvent(new MessageEvent("message", { source: view as unknown as MessageEventSource, origin, data }));

      dispatch({ mausMiniApp: 1, type: "signpost-snapshot", id: "sp-bad-origin" }, "https://evil.invalid");
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "sp-bad-origin")).toBe(true));
      expect(fixture.api).not.toHaveBeenCalled();

      fixture.api.mockResolvedValueOnce({ rows: [{ row_key: "github:catalog" }], service: { online: false } });
      dispatch({ mausMiniApp: 1, type: "signpost-snapshot", id: "sp-snap" });
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "sp-snap")).toBe(true));
      expect(fixture.api).toHaveBeenCalledWith("/api/mini-apps/sp-app-id/signpost", { method: "GET", timeoutMs: 30_000 });
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "sp-snap")?.[0]).toEqual({
        mausMiniApp: 1,
        type: "signpost-result",
        id: "sp-snap",
        result: { rows: [{ row_key: "github:catalog" }], service: { online: false } },
      });

      fixture.api.mockResolvedValueOnce({ ok: true, op: "probe-local-cli", probes: [] });
      dispatch({ mausMiniApp: 1, type: "signpost-run", id: "sp-run", payload: { op: "probe-local-cli", platform: "github" } });
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "sp-run")).toBe(true));
      expect(fixture.api).toHaveBeenCalledWith("/api/mini-apps/sp-app-id/signpost", {
        method: "POST",
        body: JSON.stringify({ op: "probe-local-cli", platform: "github" }),
        timeoutMs: 30_000,
      });

      fixture.api.mockRejectedValueOnce(new ApiError("Refused secret", 400, { code: "signpost_secret_forbidden" }));
      dispatch({ mausMiniApp: 1, type: "signpost-run", id: "sp-err", payload: { op: "sync" } });
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "sp-err")).toBe(true));
      expect(onRevoked).not.toHaveBeenCalled();
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "sp-err")?.[0]).toEqual({
        mausMiniApp: 1,
        type: "signpost-result",
        id: "sp-err",
        error: "Refused secret",
        code: "signpost_secret_forbidden",
        status: 400,
      });

      fixture.api.mockRejectedValueOnce(new ApiError("Forbidden", 403, { code: "signpost_owner_only" }));
      dispatch({ mausMiniApp: 1, type: "signpost-snapshot", id: "sp-denied" });
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "sp-denied")).toBe(true));
      expect(onRevoked).toHaveBeenCalledTimes(1);
    } finally {
      mount.retire();
    }
  });

  it("bridges trusted external anchor clicks in active custom local Mini Apps without double-opening or intercepting unsafe links", async () => {
    const customDoc: MiniAppDocument = {
      ...document,
      app: { ...app, id: "work-threads-tracker", slug: "work-threads-tracker", title: "Work Threads" },
      bindings: [],
    };
    const child = new HappyWindow({ settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
    const sent: Array<Record<string, unknown>> = [];
    const parent = { postMessage: (message: Record<string, unknown>) => sent.push(message) };
    Object.defineProperty(child, "parent", { value: parent });
    const script = /<script>([\s\S]*?)<\/script>/.exec(miniAppFrameDocument(customDoc, true).srcdoc)?.[1];
    expect(script).toBeTruthy();
    child.eval(script!);

    const init = sent.find((m) => m.method === "ui/initialize")!;
    child.dispatchEvent(new child.MessageEvent("message", {
      source: parent as unknown as HappyWindow,
      data: { jsonrpc: "2.0", id: init.id, result: { hostCapabilities: { openLinks: {} } } },
    }));
    await Promise.resolve();

    const makeClick = (
      target: { dispatchEvent: (event: InstanceType<typeof child.MouseEvent>) => boolean },
      overrides: Partial<{ isTrusted: boolean; button: number; altKey: boolean }> = {},
    ) => {
      const event = new child.MouseEvent("click", { bubbles: true, cancelable: true, button: overrides.button ?? 0, altKey: overrides.altKey ?? false });
      Object.defineProperty(event, "isTrusted", { value: overrides.isTrusted ?? true });
      target.dispatchEvent(event);
      return event;
    };

    try {
      // 1. Trusted <a target="_blank" href="https://..."> and plain <a href="https://..."> route through ui/open-link.
      const blankAnchor = child.document.createElement("a");
      blankAnchor.setAttribute("target", "_blank");
      blankAnchor.setAttribute("href", "https://example.com/thread/1");
      blankAnchor.textContent = "Read more";
      child.document.body.appendChild(blankAnchor);
      const blankClick = makeClick(blankAnchor);
      expect(blankClick.defaultPrevented).toBe(true);
      await vi.waitFor(() => expect(sent.filter((m) => m.method === "ui/open-link")).toHaveLength(1));
      expect(sent.find((m) => m.method === "ui/open-link")?.params).toEqual({ url: "https://example.com/thread/1" });

      const plainAnchor = child.document.createElement("a");
      plainAnchor.setAttribute("href", "https://example.com/thread/2");
      const span = child.document.createElement("span");
      span.textContent = "Nested";
      plainAnchor.appendChild(span);
      child.document.body.appendChild(plainAnchor);
      const plainClick = makeClick(span);
      expect(plainClick.defaultPrevented).toBe(true);
      await vi.waitFor(() => expect(sent.filter((m) => m.method === "ui/open-link")).toHaveLength(2));
      expect(sent.filter((m) => m.method === "ui/open-link")[1]?.params).toEqual({ url: "https://example.com/thread/2" });

      // 2. Anchor whose own click handler calls preventDefault() + mausApp.openSource does not double-send ui/open-link.
      const customAnchor = child.document.createElement("a");
      customAnchor.setAttribute("href", "https://example.com/custom");
      const sdk = (child as unknown as { mausApp: { openSource: (url: string) => Promise<void> } }).mausApp;
      customAnchor.addEventListener("click", (e) => {
        e.preventDefault();
        void sdk.openSource("https://example.com/custom");
      });
      child.document.body.appendChild(customAnchor);
      makeClick(customAnchor);
      await vi.waitFor(() => expect(sent.filter((m) => m.method === "ui/open-link")).toHaveLength(3));

      // 3. Untrusted, #hash, download, javascript:, file:, data:, relative, and credentialed URLs are NOT routed.
      makeClick(blankAnchor, { isTrusted: false });
      for (const [href, extra] of [
        ["#section", {}],
        ["https://example.com/file.csv", { download: "" }],
        ["javascript:alert(1)", {}],
        ["file:///etc/passwd", {}],
        ["data:text/html,hi", {}],
        ["/relative/path", {}],
        ["https://user:pass@example.com/secret", {}],
      ] as const) {
        const bad = child.document.createElement("a");
        bad.setAttribute("href", href);
        if ("download" in extra) bad.setAttribute("download", extra.download);
        child.document.body.appendChild(bad);
        makeClick(bad);
      }
      await Promise.resolve();
      expect(sent.filter((m) => m.method === "ui/open-link")).toHaveLength(3);
    } finally {
      await child.happyDOM.abort();
    }

    // 4. When openLinks is false (no desktop opener / archived), anchor clicks are NOT routed.
    const disabledChild = new HappyWindow({ settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
    const disabledSent: Array<Record<string, unknown>> = [];
    const disabledParent = { postMessage: (message: Record<string, unknown>) => disabledSent.push(message) };
    Object.defineProperty(disabledChild, "parent", { value: disabledParent });
    disabledChild.eval(/<script>([\s\S]*?)<\/script>/.exec(miniAppFrameDocument(customDoc, false).srcdoc)![1]!);
    const disabledInit = disabledSent.find((m) => m.method === "ui/initialize")!;
    disabledChild.dispatchEvent(new disabledChild.MessageEvent("message", {
      source: disabledParent as unknown as HappyWindow,
      data: { jsonrpc: "2.0", id: disabledInit.id, result: { hostCapabilities: {} } },
    }));
    await Promise.resolve();
    const disabledAnchor = disabledChild.document.createElement("a");
    disabledAnchor.setAttribute("href", "https://example.com/ignored");
    disabledChild.document.body.appendChild(disabledAnchor);
    const disabledEvent = new disabledChild.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    Object.defineProperty(disabledEvent, "isTrusted", { value: true });
    disabledAnchor.dispatchEvent(disabledEvent);
    await Promise.resolve();
    expect(disabledEvent.defaultPrevented).toBe(false);
    expect(disabledSent.filter((m) => m.method === "ui/open-link")).toHaveLength(0);
    await disabledChild.happyDOM.abort();
  });

  it("allows action-invoke and ui/open-link on visible iOS/touch/Remote PWA MiniAppFrame without parent activeElement or touch events", async () => {
    vi.stubGlobal("ogb", undefined);
    setActivePwaAuth({
      ownerKey: "https://relay.mxhan.com::env::s1",
      relayUrl: "https://relay.mxhan.com",
      token: "omb_pwa_tok",
      deviceId: "d1",
      environmentId: "env",
      sessionId: "s1",
      serverName: "Mac",
      scopes: ["client"],
      pairedAt: 1,
    });
    const openSpy = vi.fn(() => ({} as Window));
    vi.stubGlobal("open", openSpy);
    Object.defineProperties(container, { clientWidth: { value: 390 }, clientHeight: { value: 700 } });
    vi.spyOn(window.document, "visibilityState", "get").mockReturnValue("visible");
    const hasFocusSpy = vi.spyOn(window.document, "hasFocus").mockReturnValue(false);

    const pwaDoc: MiniAppDocument = {
      ...document,
      app: { ...app, id: "0643df6c-24ea-4076-87b6-572d3637a4d9", slug: "work-threads-tracker", title: "Workstation" },
    };
    const pwaState: MiniAppState = { ...state, appId: pwaDoc.app.id };
    const mount = mountMiniAppFrame({ container, document: pwaDoc, state: pwaState, onRevoked: vi.fn() });
    const view = mount.iframe.contentWindow ?? ({ postMessage: vi.fn() } as unknown as Window);
    if (!mount.iframe.contentWindow) Object.defineProperty(mount.iframe, "contentWindow", { value: view, configurable: true });
    vi.spyOn(mount.iframe, "getBoundingClientRect").mockReturnValue({
      width: 390, height: 700, top: 0, left: 0, right: 390, bottom: 700, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect);
    const posted = vi.spyOn(view, "postMessage");

    try {
      const token = decodeURIComponent((mount.iframe.getAttribute("src") ?? "").split("#shell=")[1] ?? "");
      window.dispatchEvent(new MessageEvent("message", {
        source: view as unknown as MessageEventSource,
        origin: "null",
        data: { mausMiniAppShell: 1, type: "ready", token },
      }));
      window.dispatchEvent(new MessageEvent("message", {
        source: view as unknown as MessageEventSource,
        origin: "null",
        data: { jsonrpc: "2.0", id: "init", method: "ui/initialize", params: {} },
      }));
      window.dispatchEvent(new MessageEvent("message", {
        source: view as unknown as MessageEventSource,
        origin: "null",
        data: { jsonrpc: "2.0", method: "ui/notifications/initialized" },
      }));

      // Confirm activeElement is NOT the iframe and no pointerenter/touchstart was dispatched.
      expect(window.document.activeElement).not.toBe(mount.iframe);

      fixture.api.mockResolvedValueOnce({ ok: true, affected: 1 });
      window.dispatchEvent(new MessageEvent("message", {
        source: view as unknown as MessageEventSource,
        origin: "null",
        data: {
          mausMiniApp: 1,
          type: "action-invoke",
          id: "ios-act-1",
          requestKey: "req-ios-1",
          action: { kind: "update-record", table: "items", where: { id: "row-1" }, set: { status: "resolved" } },
        },
      }));
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "ios-act-1")).toBe(true));
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "ios-act-1")?.[0])
        .toMatchObject({ type: "action-result", id: "ios-act-1", result: { ok: true, affected: 1 } });
      expect(fixture.api).toHaveBeenCalledWith(
        `/api/mini-apps/${encodeURIComponent(pwaDoc.app.id)}/action`,
        expect.objectContaining({ method: "POST" }),
      );

      window.dispatchEvent(new MessageEvent("message", {
        source: view as unknown as MessageEventSource,
        origin: "null",
        data: { jsonrpc: "2.0", id: "ios-link-1", method: "ui/open-link", params: { url: "https://example.com/item" } },
      }));
      await vi.waitFor(() => expect(openSpy).toHaveBeenCalledWith("https://example.com/item", "_blank", "noopener,noreferrer"));
    } finally {
      hasFocusSpy.mockRestore();
      mount.retire();
    }
  });

  it("rejects action-invoke and ui/open-link on hidden, zero-sized, uninitialized, or revision-mismatched MiniAppFrame", async () => {
    vi.stubGlobal("ogb", undefined);
    setActivePwaAuth({
      ownerKey: "https://relay.mxhan.com::env::s1",
      relayUrl: "https://relay.mxhan.com",
      token: "omb_pwa_tok",
      deviceId: "d1",
      environmentId: "env",
      sessionId: "s1",
      serverName: "Mac",
      scopes: ["client"],
      pairedAt: 1,
    });
    const openSpy = vi.fn(() => ({} as Window));
    vi.stubGlobal("open", openSpy);
    Object.defineProperties(container, { clientWidth: { value: 390, configurable: true }, clientHeight: { value: 700, configurable: true } });
    const visSpy = vi.spyOn(window.document, "visibilityState", "get").mockReturnValue("hidden");

    const pwaDoc: MiniAppDocument = { ...document, app: { ...app, id: "0643df6c-24ea-4076-87b6-572d3637a4d9" } };
    const pwaState: MiniAppState = { ...state, appId: pwaDoc.app.id };
    const mount = mountMiniAppFrame({ container, document: pwaDoc, state: pwaState, onRevoked: vi.fn() });
    const view = mount.iframe.contentWindow ?? ({ postMessage: vi.fn() } as unknown as Window);
    if (!mount.iframe.contentWindow) Object.defineProperty(mount.iframe, "contentWindow", { value: view, configurable: true });
    const posted = vi.spyOn(view, "postMessage");

    try {
      const token = decodeURIComponent((mount.iframe.getAttribute("src") ?? "").split("#shell=")[1] ?? "");
      window.dispatchEvent(new MessageEvent("message", {
        source: view as unknown as MessageEventSource,
        origin: "null",
        data: { mausMiniAppShell: 1, type: "ready", token },
      }));

      // 1. Uninitialized frame is rejected
      window.dispatchEvent(new MessageEvent("message", {
        source: view as unknown as MessageEventSource,
        origin: "null",
        data: { mausMiniApp: 1, type: "action-invoke", id: "uninit-1", requestKey: "req-u1", action: { kind: "append-record" } },
      }));
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "uninit-1")).toBe(true));
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "uninit-1")?.[0]).toMatchObject({ status: 503 });

      // Initialize frame
      window.dispatchEvent(new MessageEvent("message", {
        source: view as unknown as MessageEventSource,
        origin: "null",
        data: { jsonrpc: "2.0", id: "init", method: "ui/initialize", params: {} },
      }));
      window.dispatchEvent(new MessageEvent("message", {
        source: view as unknown as MessageEventSource,
        origin: "null",
        data: { jsonrpc: "2.0", method: "ui/notifications/initialized" },
      }));

      // 2. Hidden tab is rejected
      window.dispatchEvent(new MessageEvent("message", {
        source: view as unknown as MessageEventSource,
        origin: "null",
        data: { mausMiniApp: 1, type: "action-invoke", id: "hidden-1", requestKey: "req-h1", action: { kind: "append-record" } },
      }));
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "hidden-1")).toBe(true));
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "hidden-1")?.[0]).toMatchObject({ status: 403, code: "not_engaged" });

      window.dispatchEvent(new MessageEvent("message", {
        source: view as unknown as MessageEventSource,
        origin: "null",
        data: { jsonrpc: "2.0", id: "hidden-link", method: "ui/open-link", params: { url: "https://example.com" } },
      }));
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "hidden-link")).toBe(true));
      expect(openSpy).not.toHaveBeenCalled();

      // 3. Visible but zero-sized container & iframe is rejected
      visSpy.mockReturnValue("visible");
      Object.defineProperties(container, { clientWidth: { value: 0, configurable: true }, clientHeight: { value: 0, configurable: true } });
      vi.spyOn(mount.iframe, "getBoundingClientRect").mockReturnValue({
        width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}),
      } as DOMRect);
      window.dispatchEvent(new MessageEvent("message", {
        source: view as unknown as MessageEventSource,
        origin: "null",
        data: { mausMiniApp: 1, type: "action-invoke", id: "zero-1", requestKey: "req-z1", action: { kind: "append-record" } },
      }));
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "zero-1")).toBe(true));
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "zero-1")?.[0]).toMatchObject({ status: 403, code: "not_engaged" });

      // 4. Revision mismatch is rejected
      Object.defineProperties(container, { clientWidth: { value: 390, configurable: true }, clientHeight: { value: 700, configurable: true } });
      mount.update({ ...pwaState, revision: pwaDoc.app.revision + 1 }, pwaDoc);
      window.dispatchEvent(new MessageEvent("message", {
        source: view as unknown as MessageEventSource,
        origin: "null",
        data: { mausMiniApp: 1, type: "action-invoke", id: "rev-1", requestKey: "req-r1", action: { kind: "append-record" } },
      }));
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "rev-1")).toBe(true));
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "rev-1")?.[0]).toMatchObject({ status: 409, code: "revision_conflict" });
      expect(fixture.api).not.toHaveBeenCalledWith(expect.stringContaining("/action"), expect.anything());
    } finally {
      visSpy.mockRestore();
      mount.retire();
    }
  });

  it("handles clipboard-write safely with engagement, initialization, and length guards", async () => {
    const copySpy = vi.fn(async () => true);
    vi.stubGlobal("ogb", { platform: "darwin", copyText: copySpy, app: { version: "fixture", ownPage: true, blocksOpaqueFrameNavigation: true } });
    vi.stubGlobal("navigator", { clipboard: undefined });
    Object.defineProperties(container, { clientWidth: { value: 600, configurable: true }, clientHeight: { value: 700, configurable: true } });
    const mount = mountMiniAppFrame({ container, document, state, onRevoked: vi.fn() });
    const view = mount.iframe.contentWindow!;
    const posted = vi.spyOn(view, "postMessage");
    const sendOpaque = (data: unknown) => window.dispatchEvent(new MessageEvent("message", {
      source: view as unknown as MessageEventSource, origin: "null", data,
    }));
    try {
      // Uninitialized frame is rejected
      sendOpaque({ mausMiniApp: 1, type: "clipboard-write", id: "clip-uninit", text: "hello" });
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "clip-uninit")).toBe(true));
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "clip-uninit")?.[0]).toMatchObject({
        type: "clipboard-result", id: "clip-uninit", ok: false,
      });
      expect(copySpy).not.toHaveBeenCalled();

      sendOpaque({ jsonrpc: "2.0", method: "ui/notifications/initialized" });

      // Non-engaged frame is rejected
      sendOpaque({ mausMiniApp: 1, type: "clipboard-write", id: "clip-unengaged", text: "hello" });
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "clip-unengaged")).toBe(true));
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "clip-unengaged")?.[0]).toMatchObject({
        type: "clipboard-result", id: "clip-unengaged", ok: false, error: "Interact with this Mini App before copying.",
      });
      expect(copySpy).not.toHaveBeenCalled();

      // Engage frame
      vi.spyOn(window.document, "hasFocus").mockReturnValue(true);
      vi.spyOn(window.document, "activeElement", "get").mockReturnValue(mount.iframe);
      mount.iframe.dispatchEvent(new Event("pointerenter"));
      mount.iframe.dispatchEvent(new Event("focus"));
      await new Promise((r) => setTimeout(r, 10));

      // Non-string or overlong text is rejected
      sendOpaque({ mausMiniApp: 1, type: "clipboard-write", id: "clip-empty", text: "" });
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "clip-empty")).toBe(true));
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "clip-empty")?.[0]).toMatchObject({
        type: "clipboard-result", id: "clip-empty", ok: false,
      });

      sendOpaque({ mausMiniApp: 1, type: "clipboard-write", id: "clip-huge", text: "a".repeat(10_000_001) });
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "clip-huge")).toBe(true));
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "clip-huge")?.[0]).toMatchObject({
        type: "clipboard-result", id: "clip-huge", ok: false,
      });

      // Valid engaged write succeeds and preserves whitespace
      sendOpaque({ mausMiniApp: 1, type: "clipboard-write", id: "clip-ok", text: "  copied text\n" });
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "clip-ok")).toBe(true));
      expect(copySpy).toHaveBeenCalledWith("  copied text\n");
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "clip-ok")?.[0]).toMatchObject({
        type: "clipboard-result", id: "clip-ok", ok: true,
      });
    } finally {
      mount.retire();
    }
  });

  it("forwards nav-state from the frame and posts nav-back when the host Back handler runs", async () => {
    const container = window.document.createElement("div");
    window.document.body.appendChild(container);
    const navStates: boolean[] = [];
    const posted = vi.fn();
    const mount = mountMiniAppFrame({
      container,
      document,
      state,
      onRevoked: vi.fn(),
      onNavStateChange: (canGoBack) => navStates.push(canGoBack),
    });
    const view = { postMessage: posted };
    Object.defineProperty(mount.iframe, "contentWindow", { value: view, configurable: true });
    try {
      window.dispatchEvent(new MessageEvent("message", {
        source: view as unknown as MessageEventSource,
        origin: "null",
        data: { jsonrpc: "2.0", method: "ui/notifications/initialized" },
      }));
      window.dispatchEvent(new MessageEvent("message", {
        source: view as unknown as MessageEventSource,
        origin: "null",
        data: { mausMiniApp: 1, type: "nav-state", canGoBack: true },
      }));
      expect(navStates).toEqual([true]);
      mount.goBack();
      expect(posted).toHaveBeenCalledWith({ mausMiniApp: 1, type: "nav-back" }, "*");
      const built = miniAppFrameDocument(document, false);
      expect(built.srcdoc).toContain("navigation");
      expect(built.srcdoc).toContain("nav-back");
    } finally {
      mount.retire();
      container.remove();
    }
  });

  it("rejects spoofed userActivated without host engagement, keeps batch engagement after host-engaged first action, and clears on blur/hide", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const hasFocusSpy = vi.spyOn(window.document, "hasFocus").mockReturnValue(true);
    const visSpy = vi.spyOn(window.document, "visibilityState", "get").mockReturnValue("visible");
    Object.defineProperties(container, { clientWidth: { value: 600, configurable: true }, clientHeight: { value: 700, configurable: true } });

    const mount = mountMiniAppFrame({ container, document, state, onRevoked: vi.fn() });
    const view = mount.iframe.contentWindow!;
    const posted = vi.spyOn(view, "postMessage");
    const sendOpaque = (data: unknown) => window.dispatchEvent(new MessageEvent("message", {
      source: view as unknown as MessageEventSource,
      origin: "null",
      data,
    }));

    try {
      // Uninitialized frame is rejected and logged
      sendOpaque({ mausMiniApp: 1, type: "action-invoke", id: "batch-uninit", requestKey: "req-u1", action: { kind: "update-record" }, userActivated: true });
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "batch-uninit")).toBe(true));
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "batch-uninit")?.[0]).toMatchObject({ status: 503, code: "action_unavailable" });
      expect(warnSpy).toHaveBeenCalledWith("[mini-app:action]", "action_unavailable", expect.objectContaining({ appId: app.id }));

      sendOpaque({ jsonrpc: "2.0", method: "ui/notifications/initialized" });

      // Spoofed userActivated: true without host-observed engagement MUST be rejected with not_engaged
      sendOpaque({ mausMiniApp: 1, type: "action-invoke", id: "spoof-1", requestKey: "req-s1", userActivated: true, action: { kind: "update-record" } });
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "spoof-1")).toBe(true));
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "spoof-1")?.[0]).toMatchObject({ status: 403, code: "not_engaged" });
      expect(fixture.api).not.toHaveBeenCalled();

      // Host-engaged first click (pointerenter + window focus + iframe focus) succeeds,
      // then subsequent item in batch succeeds even if iframe loses focus (e.g. btn.disabled = true).
      mount.iframe.dispatchEvent(new Event("pointerenter"));
      window.dispatchEvent(new Event("focus"));
      mount.iframe.focus();
      mount.iframe.dispatchEvent(new Event("focus"));
      fixture.api.mockResolvedValueOnce({ ok: true, affected: 1 }).mockResolvedValueOnce({ ok: true, affected: 1 });

      sendOpaque({
        mausMiniApp: 1,
        type: "action-invoke",
        id: "batch-1",
        requestKey: "req-b1",
        action: { kind: "update-record", table: "items", where: { id: "row-1" }, set: { status: "done" } },
      });
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "batch-1")).toBe(true));

      mount.iframe.dispatchEvent(new Event("blur"));
      sendOpaque({
        mausMiniApp: 1,
        type: "action-invoke",
        id: "batch-2",
        requestKey: "req-b2",
        action: { kind: "update-record", table: "items", where: { id: "row-2" }, set: { status: "done" } },
      });
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "batch-2")).toBe(true));

      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "batch-1")?.[0]).toMatchObject({ type: "action-result", id: "batch-1", result: { ok: true, affected: 1 } });
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "batch-2")?.[0]).toMatchObject({ type: "action-result", id: "batch-2", result: { ok: true, affected: 1 } });
      expect(fixture.api).toHaveBeenCalledTimes(2);

      // Window blur clears batch engagement even if focus returns later without new host engagement
      window.dispatchEvent(new Event("blur"));
      sendOpaque({ mausMiniApp: 1, type: "action-invoke", id: "batch-after-blur", requestKey: "req-ab", action: { kind: "update-record" } });
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "batch-after-blur")).toBe(true));
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "batch-after-blur")?.[0]).toMatchObject({ status: 403, code: "not_engaged" });
      expect(warnSpy).toHaveBeenCalledWith("[mini-app:action]", "not_engaged", expect.objectContaining({ appId: app.id }));

      // Hidden document still rejects
      visSpy.mockReturnValue("hidden");
      container.ownerDocument.dispatchEvent(new Event("visibilitychange"));
      sendOpaque({ mausMiniApp: 1, type: "action-invoke", id: "batch-hidden", requestKey: "req-hid", action: { kind: "update-record" } });
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "batch-hidden")).toBe(true));
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "batch-hidden")?.[0]).toMatchObject({ status: 403, code: "not_engaged" });

      // Focused iframe collapsed to 0x0 (e.g. ancestor display:none) still rejects action-invoke even while activeElement === iframe
      visSpy.mockReturnValue("visible");
      Object.defineProperties(container, { clientWidth: { value: 0, configurable: true }, clientHeight: { value: 0, configurable: true } });
      const rectSpy = vi.spyOn(mount.iframe, "getBoundingClientRect").mockReturnValue({
        width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}),
      } as DOMRect);
      mount.iframe.dispatchEvent(new Event("pointerenter"));
      mount.iframe.focus();
      mount.iframe.dispatchEvent(new Event("focus"));
      expect(window.document.activeElement).toBe(mount.iframe);
      sendOpaque({ mausMiniApp: 1, type: "action-invoke", id: "collapsed-1", requestKey: "req-col", action: { kind: "update-record" } });
      await vi.waitFor(() => expect(posted.mock.calls.some(([m]) => (m as { id?: string }).id === "collapsed-1")).toBe(true));
      expect(posted.mock.calls.find(([m]) => (m as { id?: string }).id === "collapsed-1")?.[0]).toMatchObject({ status: 403, code: "not_engaged" });
      rectSpy.mockRestore();
    } finally {
      warnSpy.mockRestore();
      hasFocusSpy.mockRestore();
      visSpy.mockRestore();
      mount.retire();
    }
  });

  it("coalesces same-tick queries into one query-batch call, populates client cache, and serves full/partial hits for query-batch", async () => {
    const { clearMiniAppClientCache } = await import("./mini-app-client-cache");
    const storageKey = "omb-mini-app:batch-test";
    clearMiniAppClientCache(storageKey);

    const multiDoc: MiniAppDocument = {
      ...document,
      bindings: [
        {
          ...document.bindings[0]!,
          queries: {
            summary: document.bindings[0]!.queries.summary!,
            detail: document.bindings[0]!.queries.summary!,
            extra: document.bindings[0]!.queries.summary!,
          },
        },
      ],
    };
    const p1: MiniAppQueryResult = { columns: [{ name: "amount", type: "decimal" }], rows: [["10.00"]], revision: 7 };
    const p2: MiniAppQueryResult = { columns: [{ name: "amount", type: "decimal" }], rows: [["20.00"]], revision: 7 };
    const p3: MiniAppQueryResult = { columns: [{ name: "amount", type: "decimal" }], rows: [["30.00"]], revision: 7 };

    fixture.api.mockImplementation(async (path: string, init?: { body?: string }) => {
      if (path === `/api/mini-apps/${app.id}/query-batch`) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { queries: Array<{ queryId: string }> };
        return {
          appId: app.id,
          revision: 3,
          results: body.queries.map((q) => ({
            ok: true as const,
            result: q.queryId === "summary" ? p1 : q.queryId === "detail" ? p2 : p3,
          })),
        };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const mount = mountMiniAppFrame({ container, document: multiDoc, state, storageKey, onRevoked: vi.fn() });
    const view = mount.iframe.contentWindow!;
    const posted = vi.spyOn(view, "postMessage");
    try {
      // Two same-tick single queries coalesce into 1 POST /query-batch call.
      send(view, { mausMiniApp: 1, type: "query", id: "q-1", queryId: "summary", parameters: {} });
      send(view, { mausMiniApp: 1, type: "query", id: "q-2", queryId: "detail", parameters: {} });

      await vi.waitFor(() => {
        expect(posted).toHaveBeenCalledWith({ mausMiniApp: 1, type: "query-result", id: "q-1", result: p1 }, "*");
        expect(posted).toHaveBeenCalledWith({ mausMiniApp: 1, type: "query-result", id: "q-2", result: p2 }, "*");
      });
      expect(fixture.api).toHaveBeenCalledTimes(1);
      expect(fixture.api).toHaveBeenCalledWith(
        `/api/mini-apps/${app.id}/query-batch`,
        expect.objectContaining({ method: "POST" }),
      );

      // Re-reading a cached single query replies synchronously without any network call.
      send(view, { mausMiniApp: 1, type: "query", id: "q-1-hit", queryId: "summary", parameters: {} });
      expect(posted).toHaveBeenCalledWith({ mausMiniApp: 1, type: "query-result", id: "q-1-hit", result: p1 }, "*");
      expect(fixture.api).toHaveBeenCalledTimes(1);

      // Explicit query-batch with partial hit fetches only the missing query and returns results in original order.
      send(view, {
        mausMiniApp: 1,
        type: "query-batch",
        id: "qb-partial",
        queries: [
          { queryId: "summary", parameters: {} },
          { queryId: "extra", parameters: {} },
          { queryId: "detail", parameters: {} },
        ],
      });
      await vi.waitFor(() => {
        expect(posted).toHaveBeenCalledWith(
          { mausMiniApp: 1, type: "query-batch-result", id: "qb-partial", result: [p1, p3, p2] },
          "*",
        );
      });
      expect(fixture.api).toHaveBeenCalledTimes(2);
      const partialBody = JSON.parse(String(fixture.api.mock.calls[1]?.[1]?.body ?? "{}")) as { queries: Array<{ queryId: string }> };
      expect(partialBody.queries.map((q) => q.queryId)).toEqual(["extra"]);

      // Explicit query-batch with full cache hit performs zero network calls.
      send(view, {
        mausMiniApp: 1,
        type: "query-batch",
        id: "qb-full",
        queries: [
          { queryId: "extra", parameters: {} },
          { queryId: "summary", parameters: {} },
        ],
      });
      expect(posted).toHaveBeenCalledWith(
        { mausMiniApp: 1, type: "query-batch-result", id: "qb-full", result: [p3, p1] },
        "*",
      );
      expect(fixture.api).toHaveBeenCalledTimes(2);
    } finally {
      clearMiniAppClientCache(storageKey);
      mount.retire();
    }
  });

  it("aborts single and batch queries with only the matching reply type and avoids duplicate error replies across rapid update and retire", async () => {
    let resolveSingle!: (value: MiniAppQueryResult) => void;
    let resolveBatch!: (value: unknown) => void;
    fixture.api
      .mockImplementationOnce(() => new Promise<MiniAppQueryResult>((done) => { resolveSingle = done; }))
      .mockImplementationOnce(() => new Promise((done) => { resolveBatch = done; }));
    const mount = mountMiniAppFrame({ container, document, state, onRevoked: vi.fn() });
    const view = mount.iframe.contentWindow!;
    const posted = vi.spyOn(view, "postMessage");
    try {
      send(view, { mausMiniApp: 1, type: "query", id: "single-1", queryId: "summary", parameters: {} });
      await vi.waitFor(() => expect(fixture.api).toHaveBeenCalledTimes(1));
      send(view, { mausMiniApp: 1, type: "query-batch", id: "batch-1", queries: [{ queryId: "summary", parameters: {} }] });
      await vi.waitFor(() => expect(fixture.api).toHaveBeenCalledTimes(2));

      // Rapid back-to-back state updates followed by retire must emit exactly one matching error per request.
      mount.update({ ...state, revision: 4, data: [{ datasetId: "dataset_demo", revision: 8 }] });
      mount.update({ ...state, revision: 5, data: [{ datasetId: "dataset_demo", revision: 9 }] });
      mount.retire();

      const singleReplies = posted.mock.calls
        .map(([msg]) => msg as { type?: string; id?: string; error?: string })
        .filter((msg) => msg.id === "single-1");
      const batchReplies = posted.mock.calls
        .map(([msg]) => msg as { type?: string; id?: string; error?: string })
        .filter((msg) => msg.id === "batch-1");
      expect(singleReplies).toEqual([
        { mausMiniApp: 1, type: "query-result", id: "single-1", error: "Data changed while this report was being read. Refresh and try again." },
      ]);
      expect(batchReplies).toEqual([
        { mausMiniApp: 1, type: "query-batch-result", id: "batch-1", error: "Data changed while this report was being read. Refresh and try again." },
      ]);

      resolveSingle(page);
      resolveBatch({ appId: app.id, revision: 3, results: [{ ok: true, result: page }] });
      await Promise.resolve();
    } finally {
      mount.retire();
    }
  });

  it("propagates async storageKey resolution to the query bridge without remounting the iframe", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const { clearMiniAppClientCache, miniAppClientCache } = await import("./mini-app-client-cache");
    const lateKey = "omb-mini-app:resolved-late";
    clearMiniAppClientCache(lateKey);
    clearMiniAppClientCache(null);
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(MiniAppFrame, {
        document, state, storageKey: null, onRevoked: vi.fn(),
      })));
      const iframe = container.querySelector("iframe")!;
      expect(iframe).not.toBeNull();

      await act(async () => root.render(createElement(MiniAppFrame, {
        document, state, storageKey: lateKey, onRevoked: vi.fn(),
      })));
      expect(container.querySelector("iframe")).toBe(iframe);

      const view = iframe.contentWindow!;
      const posted = vi.spyOn(view, "postMessage");
      send(view, { mausMiniApp: 1, type: "query", id: "late-key-q", queryId: "summary", parameters: {} });
      await vi.waitFor(() => expect(posted).toHaveBeenCalledWith(
        { mausMiniApp: 1, type: "query-result", id: "late-key-q", result: page },
        "*",
      ));
      expect(miniAppClientCache(lateKey).queryCount).toBe(1);
      expect(miniAppClientCache(null).queryCount).toBe(0);
    } finally {
      clearMiniAppClientCache(lateKey);
      clearMiniAppClientCache(null);
      await act(async () => root.unmount());
    }
  });

  it("replies with JSON-RPC error envelopes when cancelling in-flight maus/dashboard.read requests while preserving legacy dashboard-result errors", async () => {
    vi.spyOn(container, "clientWidth", "get").mockReturnValue(400);
    vi.spyOn(container, "clientHeight", "get").mockReturnValue(720);
    const visibility = vi.spyOn(container.ownerDocument, "visibilityState", "get").mockReturnValue("visible");
    const resolvers: Array<(value: unknown) => void> = [];
    fixture.api.mockImplementation(() => new Promise((done) => { resolvers.push(done); }));

    const mount = mountMiniAppFrame({ container, document: usageDocument, state: usageState, onRevoked: vi.fn() });
    const view = mount.iframe.contentWindow!;
    const posted = vi.spyOn(view, "postMessage");
    const sendOpaque = (data: unknown) => window.dispatchEvent(new MessageEvent("message", {
      source: view as unknown as MessageEventSource,
      origin: "null",
      data,
    }));

    try {
      sendOpaque({ jsonrpc: "2.0", method: "ui/notifications/initialized" });

      // 1. Frame hide cancels both in-flight RPC and legacy dashboard reads with their matching protocols.
      sendOpaque({ jsonrpc: "2.0", id: "rpc-hide", method: "maus/dashboard.read", params: { selection: { resource: "usage" } } });
      sendOpaque({ mausMiniApp: 1, type: "dashboard-read", id: "legacy-hide", selection: { resource: "usage" } });
      expect(fixture.api).toHaveBeenCalledTimes(2);
      const hideSignalRpc = fixture.api.mock.calls[0]?.[1].signal as AbortSignal;
      const hideSignalLegacy = fixture.api.mock.calls[1]?.[1].signal as AbortSignal;

      visibility.mockReturnValue("hidden");
      container.ownerDocument.dispatchEvent(new Event("visibilitychange"));
      expect(hideSignalRpc.aborted).toBe(true);
      expect(hideSignalLegacy.aborted).toBe(true);

      const rpcHideReply = posted.mock.calls.find(([m]) => (m as { id?: string }).id === "rpc-hide")?.[0];
      expect(rpcHideReply).toEqual({
        jsonrpc: "2.0",
        id: "rpc-hide",
        error: {
          code: -32053,
          message: "This Activities frame is hidden.",
          data: { errorCode: "UNAVAILABLE" },
        },
      });
      const legacyHideReply = posted.mock.calls.find(([m]) => (m as { id?: string }).id === "legacy-hide")?.[0];
      expect(legacyHideReply).toEqual({
        mausMiniApp: 1,
        type: "dashboard-result",
        id: "legacy-hide",
        error: "This Activities frame is hidden.",
      });

      // Late resolution after abort must not emit any follow-up reply.
      resolvers.splice(0).forEach((resolve) => resolve({ appId: app.id, revision: 3, resource: "usage", snapshot: { status: "ready" } }));
      await Promise.resolve();
      expect(posted.mock.calls.filter(([m]) => (m as { id?: string }).id === "rpc-hide")).toHaveLength(1);
      expect(posted.mock.calls.filter(([m]) => (m as { id?: string }).id === "legacy-hide")).toHaveLength(1);

      // 2. Revision change via mount.update(...) cancels both RPC (REVISION_CONFLICT / 409) and legacy reads.
      visibility.mockReturnValue("visible");
      sendOpaque({ jsonrpc: "2.0", id: "rpc-rev", method: "maus/dashboard.read", params: { selection: { resource: "usage" } } });
      sendOpaque({ mausMiniApp: 1, type: "dashboard-read", id: "legacy-rev", selection: { resource: "usage" } });
      expect(fixture.api).toHaveBeenCalledTimes(4);

      mount.update({ ...usageState, revision: 4 });
      const rpcRevReply = posted.mock.calls.find(([m]) => (m as { id?: string }).id === "rpc-rev")?.[0];
      expect(rpcRevReply).toEqual({
        jsonrpc: "2.0",
        id: "rpc-rev",
        error: {
          code: -32009,
          message: "This dashboard changed. Refresh and try again.",
          data: { errorCode: "REVISION_CONFLICT", status: 409 },
        },
      });
      const legacyRevReply = posted.mock.calls.find(([m]) => (m as { id?: string }).id === "legacy-rev")?.[0];
      expect(legacyRevReply).toEqual({
        mausMiniApp: 1,
        type: "dashboard-result",
        id: "legacy-rev",
        error: "This dashboard changed. Refresh and try again.",
      });
    } finally {
      mount.retire();
    }
  });
});
