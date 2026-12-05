import { describe, expect, it } from "vitest";

import type { PastedMcpServer } from "@/lib/mcp-paste";
import {
  draftBody,
  draftFor,
  draftFromPaste,
  emptyDraft,
  isRemoteMcpListing,
  parseMcpArguments,
  parseMcpOAuthClient,
  rowsBody,
  rowValue,
  secretRow,
  soleKey,
  type McpDraft,
  type McpServerListing,
  type RemoteMcpListing,
  type SecretRow,
  type StdioMcpListing,
} from "./mcp-draft";

describe("isRemoteMcpListing, secretRow, and emptyDraft", () => {
  it("distinguishes remote listings from stdio listings", () => {
    const remote: RemoteMcpListing = {
      name: "linear",
      type: "http",
      url: "https://mcp.linear.app/sse",
      headerKeys: ["Authorization"],
      enabled: true,
    };
    const stdio: StdioMcpListing = {
      name: "filesystem",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem"],
      envKeys: ["HOME"],
      enabled: true,
    };

    expect(isRemoteMcpListing(remote)).toBe(true);
    expect(isRemoteMcpListing(stdio)).toBe(false);
  });

  it("allocates strictly increasing row ids and creates an empty remote draft", () => {
    const first = secretRow();
    const second = secretRow({ name: "API_KEY", value: "abc", saved: true });
    expect(second.id).toBeGreaterThan(first.id);
    expect(first).toEqual({ id: first.id, name: "", value: "" });
    expect(second).toEqual({ id: second.id, name: "API_KEY", value: "abc", saved: true });

    const draft = emptyDraft();
    expect(draft).toMatchObject({
      name: "",
      transport: "remote",
      command: "",
      args: "",
      type: "http",
      url: "",
      oauthClientId: "",
      oauthClientSecret: "",
      oauthScopes: "",
      oauthRedirectUri: "",
      oauthForgetSecret: false,
      resultBudget: "",
    });
    expect(draft.env).toHaveLength(1);
    expect(draft.headers).toHaveLength(1);
    expect(draft.headers[0]!.id).toBeGreaterThan(draft.env[0]!.id);
  });
});

describe("draftFor and draftFromPaste", () => {
  it("hydrates remote and stdio server listings into editable drafts", () => {
    const remoteWithCustomRedirect: McpServerListing = {
      name: "github",
      type: "sse",
      url: "https://api.example.test/mcp",
      headerKeys: ["Authorization", "X-Team"],
      enabled: true,
      resultBudget: 12000,
      oauth: {
        clientId: "client-123",
        scopes: ["read", "write"],
        clientSecretConfigured: true,
        redirectUri: "https://app.example.test/callback",
        redirectUriDefault: false,
      },
    };
    const remoteDraft = draftFor(remoteWithCustomRedirect);
    expect(remoteDraft).toMatchObject({
      name: "github",
      transport: "remote",
      type: "sse",
      url: "https://api.example.test/mcp",
      oauthClientId: "client-123",
      oauthScopes: "read write",
      oauthRedirectUri: "https://app.example.test/callback",
      resultBudget: "12000",
    });
    expect(remoteDraft.headers.map(({ name, value, saved }) => ({ name, value, saved }))).toEqual([
      { name: "Authorization", value: "", saved: true },
      { name: "X-Team", value: "", saved: true },
    ]);

    const remoteDefaultRedirect: McpServerListing = {
      name: "slack",
      type: "http",
      url: "https://slack.example.test/mcp",
      headerKeys: [],
      enabled: true,
      oauth: {
        scopes: [],
        clientSecretConfigured: false,
        redirectUri: "http://127.0.0.1:4100/callback",
        redirectUriDefault: true,
      },
    };
    const defaultDraft = draftFor(remoteDefaultRedirect);
    expect(defaultDraft.oauthClientId).toBe("");
    expect(defaultDraft.oauthRedirectUri).toBe("");
    expect(defaultDraft.headers).toHaveLength(1);
    expect(defaultDraft.headers[0]).toMatchObject({ name: "", value: "" });
    expect(defaultDraft.headers[0]!.saved).toBeUndefined();

    const stdioServer: McpServerListing = {
      name: "postgres",
      command: "uvx",
      args: ["mcp-server-postgres", "--read-only"],
      envKeys: ["PG_URL"],
      enabled: false,
      resultBudget: 4000,
    };
    const stdioDraft = draftFor(stdioServer);
    expect(stdioDraft).toMatchObject({
      name: "postgres",
      transport: "stdio",
      command: "uvx",
      args: "mcp-server-postgres\n--read-only",
      resultBudget: "4000",
    });
    expect(stdioDraft.env).toMatchObject([{ name: "PG_URL", value: "", saved: true }]);
  });

  it("hydrates pasted remote and stdio server definitions, preserving urlGap and empty-row defaults", () => {
    const pastedRemote: PastedMcpServer = {
      transport: "remote",
      name: "cloudflare",
      type: "http",
      url: "https://mcp.cloudflare.com/$CF_ID/sse",
      urlGap: { kind: "variable", names: ["CF_ID"], before: "https://mcp.cloudflare.com/", after: "/sse" },
      headers: [
        {
          name: "Authorization",
          value: "",
          gap: { kind: "variable", names: ["TOKEN"], before: "Bearer ", after: "" },
        },
      ],
      oauthClientId: "cf-client",
    };
    const remoteDraft = draftFromPaste(pastedRemote);
    expect(remoteDraft).toMatchObject({
      name: "cloudflare",
      transport: "remote",
      type: "http",
      url: "https://mcp.cloudflare.com/$CF_ID/sse",
      urlGap: pastedRemote.urlGap,
      oauthClientId: "cf-client",
    });
    expect(remoteDraft.headers).toMatchObject([
      {
        name: "Authorization",
        value: "",
        gap: { kind: "variable", names: ["TOKEN"], before: "Bearer ", after: "" },
      },
    ]);

    const pastedStdio: PastedMcpServer = {
      transport: "stdio",
      name: "sqlite",
      command: "npx",
      args: ["-y", "mcp-sqlite"],
      env: [],
    };
    const stdioDraft = draftFromPaste(pastedStdio);
    expect(stdioDraft).toMatchObject({
      name: "sqlite",
      transport: "stdio",
      command: "npx",
      args: "-y\nmcp-sqlite",
    });
    expect(stdioDraft.env).toMatchObject([{ name: "", value: "" }]);
  });
});

describe("rowValue and rowsBody", () => {
  it("reconstructs pasted gap values unless the typed value already includes the prefix", () => {
    const gap = { kind: "variable" as const, names: ["TOKEN"], before: "Bearer ", after: ";v=1" };
    expect(rowValue({ id: 1, name: "Authorization", value: "  secret-123  ", gap })).toBe("Bearer secret-123;v=1");
    expect(rowValue({ id: 2, name: "Authorization", value: "bearer already-prefixed", gap })).toBe("bearer already-prefixed");
    expect(rowValue({ id: 3, name: "Authorization", value: "   ", gap })).toBe("   ");
    expect(rowValue({ id: 4, name: "PLAIN", value: " keep spaces " })).toBe(" keep spaces ");
  });

  it("validates header and env rows, keeps saved blanks as true, trims headers, and never leaks secret values in errors", () => {
    const gap = { kind: "variable" as const, names: ["TOKEN"], before: "Bearer ", after: "" };
    const headerRows: SecretRow[] = [
      { id: 1, name: "   ", value: "   " },
      { id: 2, name: " Authorization ", value: " tok-1 ", gap },
      { id: 3, name: "X-Saved", value: "", saved: true },
    ];
    expect(rowsBody(headerRows, "header")).toEqual({
      ok: true,
      values: { Authorization: "Bearer tok-1", "X-Saved": true },
    });

    const envRows: SecretRow[] = [
      { id: 1, name: "API_TOKEN", value: "  preserve-edges  " },
      { id: 2, name: "SAVED_SECRET", value: "", saved: true },
    ];
    expect(rowsBody(envRows, "env")).toEqual({
      ok: true,
      values: { API_TOKEN: "  preserve-edges  ", SAVED_SECRET: true },
    });

    expect(rowsBody([{ id: 1, name: "", value: "super-secret" }], "header")).toEqual({
      ok: false,
      error: { key: "mcp.err.rowName" },
    });

    expect(rowsBody([{ id: 1, name: "Bad Header", value: "super-secret" }], "header")).toEqual({
      ok: false,
      error: { key: "mcp.headers.invalidName", params: { key: "Bad Header" } },
    });

    expect(rowsBody([{ id: 1, name: "9INVALID", value: "super-secret" }], "env")).toEqual({
      ok: false,
      error: { key: "mcp.env.invalidName", params: { key: "9INVALID" } },
    });

    expect(
      rowsBody(
        [
          { id: 1, name: "X-Api", value: "a" },
          { id: 2, name: "X-Api", value: "b" },
        ],
        "header",
      ),
    ).toEqual({
      ok: false,
      error: { key: "mcp.headers.duplicate", params: { key: "X-Api" } },
    });

    expect(
      rowsBody(
        [
          { id: 1, name: "TOKEN", value: "a" },
          { id: 2, name: "TOKEN", value: "b" },
        ],
        "env",
      ),
    ).toEqual({
      ok: false,
      error: { key: "mcp.env.duplicate", params: { key: "TOKEN" } },
    });

    expect(rowsBody([{ id: 1, name: "EMPTY_KEY", value: "" }], "env")).toEqual({
      ok: false,
      error: { key: "mcp.err.missingValue", params: { name: "EMPTY_KEY" } },
    });
  });
});

describe("parseMcpArguments and parseMcpOAuthClient", () => {
  it("splits newline-delimited CLI arguments and trims blank lines across LF and CRLF", () => {
    expect(parseMcpArguments("  -y \r\n\n  @scope/pkg \r\n   --port=3000  ")).toEqual([
      "-y",
      "@scope/pkg",
      "--port=3000",
    ]);
    expect(parseMcpArguments("   \n\t\r\n")).toEqual([]);
  });

  it("handles scope-only, new secret, preserved secret, forgotten secret, and cleared custom redirectUri", () => {
    expect(
      parseMcpOAuthClient({
        clientId: " ",
        clientSecret: "ignored",
        scopes: "   ",
        redirectUri: "https://ignored.example",
        forgetSecret: false,
      }),
    ).toBeUndefined();

    expect(
      parseMcpOAuthClient({
        clientId: "",
        clientSecret: "",
        scopes: "read, write  admin",
        redirectUri: "",
        forgetSecret: false,
      }),
    ).toEqual({ scopes: ["read", "write", "admin"] });

    expect(
      parseMcpOAuthClient(
        {
          clientId: " app-1 ",
          clientSecret: "",
          scopes: "read",
          redirectUri: "",
          forgetSecret: false,
        },
        { clientSecretConfigured: true, redirectUriDefault: false },
      ),
    ).toEqual({
      clientId: "app-1",
      clientSecret: true,
      scopes: ["read"],
      redirectUri: "",
    });

    expect(
      parseMcpOAuthClient(
        {
          clientId: "app-1",
          clientSecret: "",
          scopes: "",
          redirectUri: " https://custom.example/cb ",
          forgetSecret: true,
        },
        { clientSecretConfigured: true, redirectUriDefault: true },
      ),
    ).toEqual({
      clientId: "app-1",
      redirectUri: "https://custom.example/cb",
    });

    expect(
      parseMcpOAuthClient(
        {
          clientId: "app-1",
          clientSecret: " new-secret ",
          scopes: "",
          redirectUri: "",
          forgetSecret: true,
        },
        { clientSecretConfigured: true, redirectUriDefault: true },
      ),
    ).toEqual({
      clientId: "app-1",
      clientSecret: "new-secret",
    });
  });
});

describe("draftBody and soleKey", () => {
  it("builds valid remote and stdio request bodies and reports validation errors", () => {
    const validRemote: McpDraft = {
      ...emptyDraft(),
      name: "  github ",
      transport: "remote",
      type: "http",
      url: " https://api.github.test/mcp ",
      headers: [secretRow({ name: "Authorization", value: "Bearer xyz" })],
      oauthClientId: "cid-1",
      oauthScopes: "repo, user",
    };
    const existingRemote: RemoteMcpListing = {
      name: "github",
      type: "http",
      url: "https://api.github.test/mcp",
      headerKeys: ["Authorization"],
      enabled: true,
      oauth: {
        clientId: "cid-1",
        scopes: ["repo"],
        clientSecretConfigured: true,
        redirectUri: "https://old.example/cb",
        redirectUriDefault: false,
      },
    };
    expect(draftBody(validRemote, existingRemote)).toEqual({
      ok: true,
      body: {
        type: "http",
        url: "https://api.github.test/mcp",
        headers: { Authorization: "Bearer xyz" },
        oauth: {
          clientId: "cid-1",
          clientSecret: true,
          scopes: ["repo", "user"],
          redirectUri: "",
        },
      },
    });

    expect(draftBody({ ...validRemote, name: "   " }, undefined)).toEqual({
      ok: false,
      error: { key: "mcp.err.nameAndUrl" },
    });
    expect(draftBody({ ...validRemote, url: "ftp://invalid.example" }, undefined)).toEqual({
      ok: false,
      error: { key: "mcp.err.nameAndUrl" },
    });
    expect(draftBody({ ...validRemote, url: "https://example.test/$API_HOST/mcp" }, undefined)).toEqual({
      ok: false,
      error: { key: "mcp.paste.urlMissing" },
    });
    expect(
      draftBody({ ...validRemote, headers: [secretRow({ name: "X-Key", value: "" })] }, undefined),
    ).toEqual({
      ok: false,
      error: { key: "mcp.err.missingValue", params: { name: "X-Key" } },
    });

    const validStdio: McpDraft = {
      ...emptyDraft(),
      name: " local-fs ",
      transport: "stdio",
      command: " npx ",
      args: " -y \n @mcp/fs ",
      env: [secretRow({ name: "ROOT_DIR", value: "/tmp" })],
    };
    expect(draftBody(validStdio, undefined)).toEqual({
      ok: true,
      body: {
        command: "npx",
        args: ["-y", "@mcp/fs"],
        env: { ROOT_DIR: "/tmp" },
      },
    });

    expect(draftBody({ ...validStdio, command: "   " }, undefined)).toEqual({
      ok: false,
      error: { key: "mcp.err.nameAndCommand" },
    });
    expect(
      draftBody({ ...validStdio, env: [secretRow({ name: "1BAD", value: "x" })] }, undefined),
    ).toEqual({
      ok: false,
      error: { key: "mcp.env.invalidName", params: { key: "1BAD" } },
    });
  });

  it("extracts soleKey only for remote drafts without OAuth clientId and with exactly one named non-empty header", () => {
    const gap = { kind: "variable" as const, names: ["KEY"], before: "Bearer ", after: "" };
    const singleHeaderDraft: McpDraft = {
      ...emptyDraft(),
      transport: "remote",
      headers: [
        secretRow({ name: "", value: "" }),
        secretRow({ name: "Authorization", value: "tok-99", gap }),
      ],
    };
    expect(soleKey(singleHeaderDraft)).toBe("Bearer tok-99");

    expect(soleKey({ ...singleHeaderDraft, oauthClientId: "oauth-app" })).toBeNull();
    expect(soleKey({ ...singleHeaderDraft, transport: "stdio" })).toBeNull();
    expect(
      soleKey({
        ...singleHeaderDraft,
        headers: [secretRow({ name: "Authorization", value: "   " })],
      }),
    ).toBeNull();
    expect(
      soleKey({
        ...singleHeaderDraft,
        headers: [
          secretRow({ name: "Authorization", value: "a" }),
          secretRow({ name: "X-Other", value: "b" }),
        ],
      }),
    ).toBeNull();
  });
});
