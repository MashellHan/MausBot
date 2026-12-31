import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServerSpec, StdioMcpSpec } from "../contracts.ts";
import { BOX_NO_PROXY_ENV, BOX_PROXY_ENV, botBox } from "../bot-box/box.ts";
import { START_ENV_PREFIX } from "../mcp-inline-start.ts";
import {
  boxAdmittedEnv,
  boxProxyEnvNames,
  codexInSeccompBox,
  customServerEnvBox,
  mountMcpServer,
} from "./codex-mcp-mount.ts";

describe("server/drivers/codex-mcp-mount", () => {
  const prevOwnHttp = process.env.OMB_OWN_MCP_HTTP;

  beforeEach(() => {
    delete process.env.OMB_OWN_MCP_HTTP;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevOwnHttp === undefined) delete process.env.OMB_OWN_MCP_HTTP;
    else process.env.OMB_OWN_MCP_HTTP = prevOwnHttp;
  });

  describe("sandbox environment helpers", () => {
    it("boxProxyEnvNames returns proxy + no_proxy names only when boxed", () => {
      expect(boxProxyEnvNames(false)).toEqual([]);
      expect(boxProxyEnvNames(true)).toEqual([...BOX_PROXY_ENV, ...BOX_NO_PROXY_ENV]);
    });

    it("codexInSeccompBox is true only when botBox is enabled and seccomp is active", () => {
      const enabledSpy = vi.spyOn(botBox, "enabled");
      const seccompSpy = vi.spyOn(botBox, "seccomp");

      enabledSpy.mockReturnValue(false);
      seccompSpy.mockReturnValue("/tmp/seccomp.bpf");
      expect(codexInSeccompBox()).toBe(false);

      enabledSpy.mockReturnValue(true);
      seccompSpy.mockReturnValue(null);
      expect(codexInSeccompBox()).toBe(false);

      seccompSpy.mockReturnValue("/tmp/seccomp.bpf");
      expect(codexInSeccompBox()).toBe(true);
    });

    it("customServerEnvBox extracts deduplicated env names only for configured custom servers and boxAdmittedEnv gates on botBox.enabled()", () => {
      const customA: StdioMcpSpec = { command: "node", args: ["a.js"], env: { API_KEY: "1", SHARED: "a" } };
      const customB: StdioMcpSpec = { command: "node", args: ["b.js"], env: { SHARED: "b", TOKEN: "2" } };
      const builtin: StdioMcpSpec = { command: "node", args: ["c.js"], env: { INTERNAL_ONLY: "3" } };

      const mounted = new Map<string, StdioMcpSpec>([
        ["a", customA],
        ["b", customB],
        ["builtin", builtin],
      ]);
      const custom: Record<string, McpServerSpec> = { a: customA, b: customB };

      const allow = customServerEnvBox(custom, mounted);
      expect(allow).toEqual({ box: { allowEnv: ["API_KEY", "SHARED", "TOKEN"] } });
      expect(customServerEnvBox(undefined, mounted)).toEqual({});

      vi.spyOn(botBox, "enabled").mockReturnValue(false);
      expect([...boxAdmittedEnv(allow)]).toEqual([]);

      vi.spyOn(botBox, "enabled").mockReturnValue(true);
      expect([...boxAdmittedEnv(allow)]).toEqual(["API_KEY", "SHARED", "TOKEN"]);
    });
  });

  describe("mountMcpServer", () => {
    it("mounts stdio server into CLI -c flags with env_vars names only, TOML literalEnv, and approval mode", () => {
      const argv: string[] = [];
      const env: Record<string, string | undefined> = {};
      const written = new Set<string>();
      const server: StdioMcpSpec = {
        command: "/usr/bin/node",
        args: ["server.js", "--flag"],
        env: { SECRET_TOKEN: "top-secret", SHARED: "1" },
      };

      mountMcpServer(argv, env, "notes", server, "approve", { NODE_ENV: "production" }, written, ["SHARED", "HTTPS_PROXY"]);

      expect(env).toEqual({ SECRET_TOKEN: "top-secret", SHARED: "1" });
      expect([...written]).toEqual(["SECRET_TOKEN", "SHARED"]);
      expect(argv).toEqual([
        "-c", 'mcp_servers.notes.command="/usr/bin/node"',
        "-c", 'mcp_servers.notes.args=["server.js","--flag"]',
        "-c", 'mcp_servers.notes.env_vars=["SECRET_TOKEN","SHARED","HTTPS_PROXY"]',
        "-c", 'mcp_servers.notes.env={ "NODE_ENV" = "production" }',
        "-c", 'mcp_servers.notes.default_tools_approval_mode="approve"',
      ]);
      // Credentials must never appear in CLI arguments
      expect(argv.join(" ")).not.toContain("top-secret");
    });

    it("omits default_tools_approval_mode when approval is prompt and omits env table when empty", () => {
      const config: Record<string, unknown> = {};
      const env: Record<string, string | undefined> = {};
      const server: StdioMcpSpec = {
        command: "python3",
        args: ["-m", "mcp"],
        env: { PY_TOKEN: "secret-2" },
      };

      mountMcpServer(config, env, "py", server, "prompt");

      expect(env.PY_TOKEN).toBe("secret-2");
      expect(config["mcp_servers.py.command"]).toBe("python3");
      expect(config["mcp_servers.py.args"]).toEqual(["-m", "mcp"]);
      expect(config["mcp_servers.py.env_vars"]).toEqual(["PY_TOKEN"]);
      expect("mcp_servers.py.env" in config).toBe(false);
      expect("mcp_servers.py.default_tools_approval_mode" in config).toBe(false);
    });

    it("rewrites oversized inline node -e mounts for object thread config via directStart with ELECTRON_RUN_AS_NODE and START_ENV_PREFIX", () => {
      const config: Record<string, unknown> = {};
      const env: Record<string, string | undefined> = {};
      const longCode = `const pad = "${"a".repeat(20_000)}"; console.log(pad.length);`;
      const server: StdioMcpSpec = {
        command: "/usr/local/bin/node",
        args: ["-e", longCode],
        env: { PROXY_SECRET: "keep-out-of-config" },
      };

      mountMcpServer(config, env, "inline", server, "auto", { CUSTOM_LITERAL: "yes" });

      expect(config["mcp_servers.inline.command"]).toBe(process.execPath);
      expect(config["mcp_servers.inline.env_vars"]).toEqual(["PROXY_SECRET"]);
      expect(config["mcp_servers.inline.default_tools_approval_mode"]).toBe("auto");
      const mountEnv = config["mcp_servers.inline.env"] as Record<string, string>;
      expect(mountEnv.CUSTOM_LITERAL).toBe("yes");
      expect(mountEnv.ELECTRON_RUN_AS_NODE).toBe("1");
      expect(Object.keys(mountEnv).some((k) => k.startsWith(START_ENV_PREFIX))).toBe(true);
      expect(JSON.stringify(config)).not.toContain("keep-out-of-config");
    });
  });
});
